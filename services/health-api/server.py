"""Authenticated per-user Health API server (Python stdlib + SQLite WAL).

Mirrors services/audiobook-sync/server.py security model:
- Authenticates requests against AList /alist/api/me (per-user isolation by AList user_id).
- Dedicated per-user Bearer token for Apple Health Webhook (Health Auto Export / iOS Shortcuts).
- Serves private original medical reports strictly within the authenticated user's directory.
"""
import base64
import csv
import email
import gzip
import html
import io
import json
import mimetypes
import os
import re
import secrets
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from collections import defaultdict
from datetime import date, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from analytics import (
    analyze_meal,
    answer_health_question,
    compute_dynamic_baselines,
    compute_ema,
    compute_tag_impacts,
    load_llm_config,
    ocr_lab_report,
)
from db import (
    connect,
    ensure_user_initialized,
    initialize_database,
    map_system_group,
    now_ms,
    safe_json_loads,
)

DB_PATH = os.environ.get("GARDEN_HEALTH_DB", "health.sqlite3")
FILES_ROOT = Path(os.environ.get("GARDEN_HEALTH_FILES", "health-files")).resolve()
ALIST_ME = os.environ.get("GARDEN_ALIST_ME", "http://127.0.0.1:5244/alist/api/me")
AUTH_MODE = os.environ.get("GARDEN_HEALTH_AUTH_MODE", "alist")  # 'alist' | 'dev'
ALLOWED_ORIGINS = {
    "https://notes.melyi.uk",
    "https://melyi.uk:8089",
    "https://melyi.uk",
    "http://10.0.0.85:8088",
}
ALLOW_LOCAL_ORIGINS = os.environ.get("GARDEN_HEALTH_ALLOW_LOCAL", "0") == "1"
MAX_BODY = 24 * 1024 * 1024  # 24 MB for PDF / photo uploads
MAX_WEBHOOK_BODY = 128 * 1024 * 1024  # 128 MB for full historical Apple Health JSON exports


def authenticate_alist(token: str, client_id: str = "", device_key: str = ""):
  if AUTH_MODE == "dev":
    if token == "dev-token-user2":
      return (2, "member2", False)
    if token:
      return (1, "admin", True)
    return None
  if not token or len(token) > 8192:
    return None
  if len(client_id) > 512 or len(device_key) > 8192:
    return None
  headers = {"Authorization": token}
  if client_id:
    headers["Client-Id"] = client_id
  if device_key:
    headers["Device-Key"] = device_key
  req = urllib.request.Request(ALIST_ME, headers=headers)
  try:
    with urllib.request.urlopen(req, timeout=5) as resp:
      result = json.load(resp)
    user = result.get("data") or {}
    role = user.get("role")
    if isinstance(role, list):
      allowed_role = bool(role) and all(type(v) is int and v > 0 and v != 1 for v in role)
      is_admin = 2 in role
    else:
      allowed_role = type(role) is int and role in (0, 2)
      is_admin = role == 2
    if result.get("code") != 200 or user.get("disabled") is not False or not allowed_role:
      return None
    user_id = user.get("id")
    username = str(user.get("username") or f"user-{user_id}")
    if isinstance(user_id, int) and not isinstance(user_id, bool) and user_id > 0:
      return (user_id, username, is_admin)
    return None
  except (OSError, ValueError, urllib.error.URLError):
    return None


def _eval_ruler_status(val: float, target: dict) -> tuple[str, str]:
  direction = target.get("direction", "low")
  clin_max = target.get("clinical_max")
  clin_min = target.get("clinical_min")
  opt_max = target.get("optimal_max")
  opt_min = target.get("optimal_min")
  if direction == "low":
    if clin_max is not None and val > clin_max * 1.15:
      return "alert", "警惕"
    if clin_max is not None and val > clin_max:
      return "warn", "偏高"
    if opt_max is not None and val > opt_max:
      return "warn", "临界"
    return "ok", "达标"
  else:
    if clin_min is not None and val < clin_min * 0.85:
      return "alert", "警惕"
    if clin_min is not None and val < clin_min:
      return "warn", "偏低"
    if opt_min is not None and val < opt_min:
      return "warn", "偏低"
    return "ok", "达标"


VITAL_TO_LAB_MAP = {
    "weight": ("Weight", "体重", "一般体征/体成分", "vitals", "kg"),
    "bmi": ("BMI", "体重指数", "一般体征/体成分", "vitals", "kg/m²"),
    "sbp": ("SBP", "收缩压", "一般体征/体成分", "vitals", "mmHg"),
    "dbp": ("DBP", "舒张压", "一般体征/体成分", "vitals", "mmHg"),
    "fpg": ("FPG/GLU", "空腹血糖", "糖代谢", "glucose", "mmol/L"),
    "rhr": ("HR", "静息心率", "一般体征/体成分", "vitals", "次/分"),
    "pulse": ("HR", "静息心率", "一般体征/体成分", "vitals", "次/分"),
    "body_fat": ("BodyFat%", "体脂肪率", "一般体征/体成分", "vitals", "%"),
    "waist": ("Waist", "腰围", "一般体征/体成分", "vitals", "cm"),
    "height": ("Height", "身高", "一般体征/体成分", "vitals", "cm"),
    "ppg_2h": ("2hPG", "餐后2小时血糖", "糖代谢", "glucose", "mmol/L"),
    "steps": ("Steps", "每日步数", "一般体征/体成分", "vitals", "步"),
    "sleep_min": ("Sleep", "睡眠时长", "一般体征/体成分", "vitals", "min"),
    "hrv": ("HRV", "心率变异性", "一般体征/体成分", "vitals", "ms"),
}


def _date_sort_key(date_str: str, year: int = 0) -> str:
  s = str(date_str or "").strip()
  m = re.match(r"^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{2}:\d{2}(?::\d{2})?))?", s)
  if m:
    base = f"{m.group(1)}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    return f"{base}T{m.group(4)}" if m.group(4) else f"{base}T00:00:00"
  m_ym = re.match(r"^(\d{4})[-/](\d{1,2})", s)
  if m_ym:
    return f"{m_ym.group(1)}-{int(m_ym.group(2)):02d}-15T00:00:00"
  if "近期" in s and year:
    return f"{year}-03-01T00:00:00"
  yr = year or (int(re.search(r"(19\d{2}|20\d{2})", s).group(1)) if re.search(r"(19\d{2}|20\d{2})", s) else 0)
  return f"{yr:04d}-06-15T00:00:00" if yr else "0000-00-00T00:00:00"


def build_bootstrap(db, user_id: int, username: str = "", is_admin: bool = False) -> dict:
  ensure_user_initialized(db, user_id, username)
  today_str = date.today().isoformat()

  prof_row = db.execute("SELECT * FROM user_profile WHERE user_id=?", (user_id,)).fetchone()
  profile = dict(prof_row) if prof_row else {}
  settings_row = db.execute("SELECT * FROM user_settings WHERE user_id=?", (user_id,)).fetchone()
  settings = dict(settings_row) if settings_row else {}

  # Lab results & Vitals
  lab_rows = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM lab_results WHERE user_id=? ORDER BY year ASC, checkup_date ASC, id ASC",
          (user_id,),
      ).fetchall()
  ]
  vital_rows = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM vitals_daily WHERE user_id=? ORDER BY recorded_at ASC, id ASC",
          (user_id,),
      ).fetchall()
  ]
  targets = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM lab_targets WHERE user_id=? ORDER BY pinned DESC, id ASC",
          (user_id,),
      ).fetchall()
  ]

  # Unified per-indicator timeline combining lab_results + non-overlapping vitals_daily
  unified_by_code: dict[str, list[dict]] = defaultdict(list)
  lab_years_by_code: dict[str, set[int]] = defaultdict(set)
  lab_days_by_code: dict[str, set[str]] = defaultdict(set)
  code_meta: dict[str, dict] = {}

  for r in lab_rows:
    code = r["indicator_code"]
    yr = int(r["year"] or 0)
    skey = _date_sort_key(r["checkup_date"], yr)
    day_key = skey[:10]
    if yr:
      lab_years_by_code[code].add(yr)
    lab_days_by_code[code].add(day_key)
    code_meta[code] = {
        "name": r["indicator_cn"],
        "category": r["category"],
        "system_group": r["system_group"],
        "unit": r["unit"],
        "ref_range": r["ref_range"],
    }
    unified_by_code[code].append({
        "record_type": "lab",
        "id": r["id"],
        "date": r["checkup_date"],
        "sort_key": skey,
        "year": yr,
        "value": round(float(r["value_num"]), 2) if r["value_num"] is not None else None,
        "value_text": r["value_text"] or "",
        "unit": r["unit"] or "",
        "institution": r["institution"] or "",
        "ref_range": r["ref_range"] or "",
        "flag": r["abnormal_flag"] or "",
        "notes": r["notes"] or "",
        "source": r["source"] or "import",
    })

  for v in vital_rows:
    mapped = VITAL_TO_LAB_MAP.get(v["metric_type"])
    if not mapped:
      continue
    code, cn, cat, sgroup, def_unit = mapped
    rec_at = str(v["recorded_at"] or "")
    skey = _date_sort_key(rec_at)
    yr = int(skey[:4]) if skey[:4].isdigit() else 0
    day_key = skey[:10]
    # Avoid duplicating historical CSV import rows that already exist in lab_results for that year/day
    if v["source"] == "apple_health_import" and (day_key in lab_days_by_code[code] or yr in lab_years_by_code[code]):
      continue
    if code not in code_meta:
      code_meta[code] = {"name": cn, "category": cat, "system_group": sgroup, "unit": v["unit"] or def_unit, "ref_range": ""}
    disp_date = rec_at[:10] if len(rec_at) >= 10 else rec_at
    if len(rec_at) >= 16 and not rec_at[11:16] in ("00:00", "23:59", "12:00", "08:30"):
      disp_date = rec_at[:16].replace("T", " ")
    unified_by_code[code].append({
        "record_type": "vital",
        "id": v["id"],
        "metric_type": v["metric_type"],
        "recorded_at": rec_at,
        "date": disp_date,
        "sort_key": skey,
        "year": yr,
        "value": round(float(v["value"]), 2),
        "value_text": "",
        "unit": code_meta[code]["unit"] or v["unit"] or def_unit,
        "institution": v["context"] or ("Apple Health" if v["source"] == "apple_health" else "日常自录"),
        "ref_range": code_meta[code]["ref_range"],
        "flag": "",
        "notes": v["note"] or "",
        "source": v["source"] or "manual",
    })

  for code in unified_by_code:
    unified_by_code[code].sort(key=lambda x: (x["sort_key"], x["id"]))

  dual_rulers = []
  for t in targets:
    code = t["indicator_code"]
    series = [x for x in unified_by_code.get(code, []) if x["value"] is not None]
    if not series:
      continue
    nums = [float(x["value"]) for x in series]
    latest = series[-1]
    val = float(latest["value"])
    st, lbl = _eval_ruler_status(val, t)
    direction = t["direction"]
    opt_txt = f"个人最优 <{t['optimal_max']}" if direction == "low" else f"个人最优 ≥{t['optimal_min']}"
    clin_txt = f"临床参考 <{t['clinical_max']}" if direction == "low" else f"临床参考 ≥{t['clinical_min']}"
    dual_rulers.append({
        **t,
        "value": round(val, 2),
        "checkup_date": latest["date"],
        "institution": latest["institution"],
        "status": st,
        "status_label": lbl,
        "optimal_text": opt_txt,
        "clinical_text": clin_txt,
        "peak": round(max(nums), 2),
        "min_val": round(min(nums), 2),
        "avg": round(sum(nums) / len(nums), 2),
        "count": len(nums),
        "latest_notes": latest.get("notes") or t.get("notes") or "",
        "series": series,
    })

  # All numeric + text indicator catalog (unified labs + recent daily vitals)
  indicator_catalog = []
  for code, rows in unified_by_code.items():
    num_rows = [x for x in rows if x["value"] is not None]
    if not num_rows:
      continue
    meta = code_meta[code]
    latest = num_rows[-1]
    vals = [float(x["value"]) for x in num_rows]
    indicator_catalog.append({
        "code": code,
        "name": meta["name"],
        "category": meta["category"],
        "system_group": meta["system_group"],
        "unit": meta["unit"] or latest["unit"],
        "latest": round(vals[-1], 2),
        "latest_date": latest["date"],
        "ref_range": meta["ref_range"] or latest["ref_range"],
        "abnormal_flag": latest["flag"],
        "count": len(vals),
        "peak": round(max(vals), 2),
        "avg": round(sum(vals) / len(vals), 2),
        "series": num_rows,
        "all_records": rows,
    })
  indicator_catalog.sort(key=lambda x: (-x["count"], x["category"], x["code"]))

  latest_vitals: dict[str, dict] = {}
  for v in vital_rows:
    latest_vitals[v["metric_type"]] = v

  # Daily glucose paired series (last 90 records)
  daily_map: dict[str, dict] = defaultdict(lambda: {"date": "", "fpg": None, "ppg": None, "sbp": None, "dbp": None, "weight": None, "steps": None, "sleep_min": None})
  for v in vital_rows:
    d = str(v["recorded_at"])[:10]
    slot = daily_map[d]
    slot["date"] = d
    mt = v["metric_type"]
    if mt == "fpg" or (mt == "glucose" and "空腹" in (v.get("context") or "")):
      slot["fpg"] = round(float(v["value"]), 2)
    elif mt in ("ppg_2h", "ppg") or (mt == "glucose" and "餐后" in (v.get("context") or "")):
      slot["ppg"] = round(float(v["value"]), 2)
    elif mt in ("sbp", "dbp", "weight", "steps", "sleep_min"):
      slot[mt] = round(float(v["value"]), 1)
  daily_series = sorted(daily_map.values(), key=lambda x: x["date"])[-90:]
  fpg_ema = compute_ema([x["fpg"] for x in daily_series])
  wt_ema = compute_ema([x["weight"] for x in daily_series])
  for i, row in enumerate(daily_series):
    row["fpg_ema"] = fpg_ema[i]
    row["weight_ema"] = wt_ema[i]

  # Tags & subjective
  all_tags_rows = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM daily_tags_symptoms WHERE user_id=? ORDER BY log_date DESC LIMIT 90",
          (user_id,),
      ).fetchall()
  ]
  today_tag_row = next((r for r in all_tags_rows if r["log_date"] == today_str), None)
  today_tags = {
      "log_date": today_str,
      "tags": safe_json_loads(today_tag_row["tags_json"], []) if today_tag_row else [],
      "energy_score": today_tag_row["energy_score"] if today_tag_row else 4,
      "sleep_score": today_tag_row["sleep_score"] if today_tag_row else 4,
      "comfort_score": today_tag_row["comfort_score"] if today_tag_row else 5,
      "symptom_note": today_tag_row["symptom_note"] if today_tag_row else "",
  }

  # Todos (auto-populate default daily reminders for today if none exist yet and user has labs)
  todo_rows = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM todos WHERE user_id=? AND log_date=? ORDER BY id ASC",
          (user_id, today_str),
      ).fetchall()
  ]
  if not todo_rows and lab_rows:
    defaults = [
        ("早晚家庭血压测量（静息连测取均值）", "补齐日常家庭血压基线", "bp"),
        ("晚餐后 2 小时指尖血糖监测", "观察主食结构对餐后峰值影响", "glucose"),
        ("中等强度有氧运动 30 分钟", "餐后快走 / 游泳，目标心率 115–130 bpm", "exercise"),
    ]
    ts = now_ms()
    for title, sub, kind in defaults:
      db.execute(
          "INSERT INTO todos(user_id, log_date, title, subtitle, done, kind, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
          (user_id, today_str, title, sub, kind, ts),
      )
    todo_rows = [
        dict(r)
        for r in db.execute(
            "SELECT * FROM todos WHERE user_id=? AND log_date=? ORDER BY id ASC",
            (user_id, today_str),
        ).fetchall()
    ]

  # Medications + today's check-in state
  med_rows = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM medications WHERE user_id=? AND active=1 ORDER BY id ASC",
          (user_id,),
      ).fetchall()
  ]
  taken_today = {
      r["med_id"]: dict(r)
      for r in db.execute(
          "SELECT * FROM medication_logs WHERE user_id=? AND log_date=?",
          (user_id, today_str),
      ).fetchall()
  }
  for m in med_rows:
    log = taken_today.get(m["id"])
    m["taken_today"] = bool(log and log.get("status") == "taken")
    m["side_effect_note"] = log.get("side_effect_note", "") if log else ""
    m["low_stock"] = m["remaining_units"] <= m["warn_days"]

  # Imaging & echo
  imaging = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM imaging_records WHERE user_id=? ORDER BY exam_date DESC, id DESC",
          (user_id,),
      ).fetchall()
  ]
  echo_comparisons = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM echo_comparisons WHERE user_id=? ORDER BY id ASC",
          (user_id,),
      ).fetchall()
  ]

  # Report archive + files
  reports = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM report_archive WHERE user_id=? ORDER BY year DESC, checkup_date DESC, id DESC",
          (user_id,),
      ).fetchall()
  ]
  files = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM report_files WHERE user_id=? ORDER BY year DESC, orig_name ASC",
          (user_id,),
      ).fetchall()
  ]
  files_by_report: dict[int, list[dict]] = defaultdict(list)
  unlinked_files = []
  for f in files:
    if f.get("report_id"):
      files_by_report[f["report_id"]].append(f)
    else:
      unlinked_files.append(f)
  for rep in reports:
    rep["files"] = files_by_report.get(rep["id"], [])

  # Meals, Rechecks, Experiments, Interventions, AI Chat
  meals = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM meals_logs WHERE user_id=? ORDER BY eaten_at DESC, id DESC LIMIT 40",
          (user_id,),
      ).fetchall()
  ]
  recheck_items = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM recheck_items WHERE user_id=? ORDER BY done ASC, interval_days ASC, id ASC",
          (user_id,),
      ).fetchall()
  ]
  experiments = []
  for r in db.execute("SELECT * FROM experiments WHERE user_id=? ORDER BY id DESC LIMIT 10", (user_id,)).fetchall():
    item = dict(r)
    item["days"] = safe_json_loads(item.pop("days_json", "[]"), [])
    experiments.append(item)
  interventions = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM interventions WHERE user_id=? ORDER BY event_date ASC",
          (user_id,),
      ).fetchall()
  ]
  ai_messages = []
  for r in db.execute("SELECT * FROM ai_messages WHERE user_id=? ORDER BY id ASC LIMIT 50", (user_id,)).fetchall():
    m = dict(r)
    m["citations"] = safe_json_loads(m.pop("citations_json", "[]"), [])
    ai_messages.append(m)

  tag_impacts = compute_tag_impacts(vital_rows, all_tags_rows)
  baseline_alerts = compute_dynamic_baselines(vital_rows)
  llm_cfg = load_llm_config()

  return {
      "account": {"user_id": user_id, "username": username, "is_admin": is_admin},
      "profile": profile,
      "settings": {
          "webhook_token": settings.get("webhook_token", ""),
          "last_apple_sync_at": settings.get("last_apple_sync_at", 0),
          "llm_configured": llm_cfg["configured"],
          "llm_engine": f"{llm_cfg['provider']}:{llm_cfg['model']}" if llm_cfg["configured"] else "local-grounded",
      },
      "counts": {
          "labs": len(lab_rows),
          "reports": len(reports),
          "files": len(files),
          "vitals": len(vital_rows),
          "indicators": len(indicator_catalog),
      },
      "latest_vitals": latest_vitals,
      "vitals_list": list(reversed(vital_rows[-150:])),
      "daily_series": daily_series,
      "today_tags": today_tags,
      "todos": todo_rows,
      "medications": med_rows,
      "dual_rulers": dual_rulers,
      "indicator_catalog": indicator_catalog,
      "imaging": imaging,
      "echo_comparisons": echo_comparisons,
      "reports": reports,
      "unlinked_files": unlinked_files,
      "meals": meals,
      "recheck_items": recheck_items,
      "experiments": experiments,
      "interventions": interventions,
      "tag_impacts": tag_impacts,
      "baseline_alerts": baseline_alerts,
      "ai_messages": ai_messages,
  }


def _calc_meal_score(carbs: float, ppg: float | None) -> int:
  if ppg is not None:
    return max(35, min(98, round(105 - max(0, ppg - 6.0) * 14)))
  return max(45, min(96, round(92 - max(0, carbs - 40) * 0.6)))


def _valid_iso_date(raw: str | None) -> str:
  s = str(raw or "").strip()[:10]
  if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
    try:
      date.fromisoformat(s)
      return s
    except ValueError:
      pass
  return date.today().isoformat()


def build_diary(db, user_id: int, target_date: str) -> dict:
  d = _valid_iso_date(target_date)
  like_d = f"{d}%"

  tag_row = db.execute(
      "SELECT * FROM daily_tags_symptoms WHERE user_id=? AND log_date=?",
      (user_id, d),
  ).fetchone()
  tags_symptoms = {
      "log_date": d,
      "tags": safe_json_loads(tag_row["tags_json"], []) if tag_row else [],
      "energy_score": tag_row["energy_score"] if tag_row else 4,
      "sleep_score": tag_row["sleep_score"] if tag_row else 4,
      "comfort_score": tag_row["comfort_score"] if tag_row else 5,
      "symptom_note": tag_row["symptom_note"] if tag_row else "",
      "exists": bool(tag_row),
  }

  vitals = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM vitals_daily WHERE user_id=? AND substr(recorded_at,1,10)=? ORDER BY recorded_at ASC, id ASC",
          (user_id, d),
      ).fetchall()
  ]
  meals = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM meals_logs WHERE user_id=? AND substr(eaten_at,1,10)=? ORDER BY eaten_at ASC, id ASC",
          (user_id, d),
      ).fetchall()
  ]
  todos = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM todos WHERE user_id=? AND log_date=? ORDER BY id ASC",
          (user_id, d),
      ).fetchall()
  ]
  labs = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM lab_results WHERE user_id=? AND checkup_date LIKE ? ORDER BY category ASC, id ASC",
          (user_id, like_d),
      ).fetchall()
  ]
  interventions = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM interventions WHERE user_id=? AND event_date=? ORDER BY id ASC",
          (user_id, d),
      ).fetchall()
  ]
  reports = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM report_archive WHERE user_id=? AND checkup_date LIKE ? ORDER BY id ASC",
          (user_id, like_d),
      ).fetchall()
  ]
  if reports:
    rep_ids = [r["id"] for r in reports]
    placeholders = ",".join("?" for _ in rep_ids)
    rfiles = [
        dict(f)
        for f in db.execute(
            f"SELECT * FROM report_files WHERE user_id=? AND report_id IN ({placeholders}) ORDER BY orig_name ASC",
            (user_id, *rep_ids),
        ).fetchall()
    ]
    by_rep: dict[int, list[dict]] = defaultdict(list)
    for f in rfiles:
      by_rep[f["report_id"]].append(f)
    for r in reports:
      r["files"] = by_rep.get(r["id"], [])

  med_rows = [
      dict(r)
      for r in db.execute(
          "SELECT * FROM medications WHERE user_id=? AND active=1 ORDER BY id ASC",
          (user_id,),
      ).fetchall()
  ]
  med_logs = {
      r["med_id"]: dict(r)
      for r in db.execute(
          "SELECT * FROM medication_logs WHERE user_id=? AND log_date=?",
          (user_id, d),
      ).fetchall()
  }
  for m in med_rows:
    log = med_logs.get(m["id"])
    m["taken_on_date"] = bool(log and log.get("status") == "taken")
    m["side_effect_note"] = log.get("side_effect_note", "") if log else ""
    m["taken_at"] = log.get("taken_at") if log else None
    m["low_stock"] = m["remaining_units"] <= m["warn_days"]

  # Build calendar dot index across user records for the selected month & recent dates
  month_prefix = f"{d[:7]}%"
  active_dates: dict[str, dict] = {}

  def _mark(dt_str: str, kind: str, cnt: int):
    ds = str(dt_str or "")[:10]
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", ds):
      return
    slot = active_dates.setdefault(ds, {"vitals": 0, "meals": 0, "meds": 0, "tags": 0, "labs": 0})
    slot[kind] += int(cnt)

  for r in db.execute(
      "SELECT substr(recorded_at,1,10) AS dt, COUNT(*) AS c FROM vitals_daily WHERE user_id=? AND (recorded_at LIKE ? OR recorded_at >= date('now','-45 days')) GROUP BY dt",
      (user_id, month_prefix),
  ):
    _mark(r["dt"], "vitals", r["c"])
  for r in db.execute(
      "SELECT substr(eaten_at,1,10) AS dt, COUNT(*) AS c FROM meals_logs WHERE user_id=? AND (eaten_at LIKE ? OR eaten_at >= date('now','-45 days')) GROUP BY dt",
      (user_id, month_prefix),
  ):
    _mark(r["dt"], "meals", r["c"])
  for r in db.execute(
      "SELECT log_date AS dt, COUNT(*) AS c FROM medication_logs WHERE user_id=? AND status='taken' AND (log_date LIKE ? OR log_date >= date('now','-45 days')) GROUP BY dt",
      (user_id, month_prefix),
  ):
    _mark(r["dt"], "meds", r["c"])
  for r in db.execute(
      "SELECT log_date AS dt, COUNT(*) AS c FROM daily_tags_symptoms WHERE user_id=? AND (log_date LIKE ? OR log_date >= date('now','-45 days')) GROUP BY dt",
      (user_id, month_prefix),
  ):
    _mark(r["dt"], "tags", r["c"])
  for r in db.execute(
      "SELECT substr(checkup_date,1,10) AS dt, COUNT(*) AS c FROM lab_results WHERE user_id=? AND checkup_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' GROUP BY dt",
      (user_id,),
  ):
    _mark(r["dt"], "labs", r["c"])

  return {
      "date": d,
      "tags_symptoms": tags_symptoms,
      "vitals": vitals,
      "meals": meals,
      "medications": med_rows,
      "todos": todos,
      "labs": labs,
      "interventions": interventions,
      "reports": reports,
      "active_dates": active_dates,
  }


def _render_docx_as_html(path: Path, title: str) -> bytes:
  with zipfile.ZipFile(path) as z:
    root = ET.fromstring(z.read("word/document.xml"))
  paras = []
  for p in root.iter("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}p"):
    txt = "".join(t.text or "" for t in p.iter("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}t")).strip()
    if txt:
      if re.match(r"^[一二三四五六七八九十]+、|^\d+\.\s", txt) and len(txt) < 42:
        paras.append(f"<h2>{html.escape(txt)}</h2>")
      else:
        paras.append(f"<p>{html.escape(txt)}</p>")
  doc = f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>{html.escape(title)}</title>
  <style>body{{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;max-width:740px;margin:0 auto;padding:24px 20px 60px;line-height:1.7;color:#1c1c1e;background:#fff}}h1{{font-size:22px;margin:0 0 18px;padding-bottom:12px;border-bottom:1px solid #e5e5ea}}h2{{font-size:17px;margin:22px 0 8px;color:#007aff}}p{{font-size:15px;margin:0 0 10px}}</style>
  </head><body><h1>{html.escape(title)}</h1>{"".join(paras)}</body></html>"""
  return doc.encode("utf-8")


def _render_mht_as_html(path: Path) -> bytes:
  raw = path.read_bytes()
  msg = email.message_from_bytes(raw)
  if msg.is_multipart():
    for part in msg.walk():
      if part.get_content_type() == "text/html":
        payload = part.get_payload(decode=True)
        if payload:
          charset = part.get_content_charset() or "utf-8"
          try:
            text = payload.decode(charset, errors="replace")
          except LookupError:
            text = payload.decode("gb18030", errors="replace")
          return text.encode("utf-8")
  return raw


def _parse_apple_health_payload(payload: dict) -> list[dict]:
  """Accept both Health Auto Export format (v1/v2) and simplified iOS Shortcuts payloads."""
  out = []
  name_map = {
      "blood_glucose": ("fpg", "mmol/L"),
      "bloodglucose": ("fpg", "mmol/L"),
      "glucose": ("fpg", "mmol/L"),
      "fpg": ("fpg", "mmol/L"),
      "ppg": ("ppg_2h", "mmol/L"),
      "ppg_2h": ("ppg_2h", "mmol/L"),
      "weight_body_mass": ("weight", "kg"),
      "body_mass": ("weight", "kg"),
      "weight": ("weight", "kg"),
      "body_mass_index": ("bmi", "kg/m²"),
      "body_fat_percentage": ("body_fat", "%"),
      "waist_circumference": ("waist", "cm"),
      "step_count": ("steps", "步"),
      "steps": ("steps", "步"),
      "resting_heart_rate": ("rhr", "bpm"),
      "heart_rate": ("pulse", "bpm"),
      "heart_rate_variability": ("hrv", "ms"),
      "hrv": ("hrv", "ms"),
      "sleep_analysis": ("sleep_min", "min"),
      "sleep_min": ("sleep_min", "min"),
      "apple_exercise_time": ("exercise_min", "min"),
      "exercise_min": ("exercise_min", "min"),
      "blood_pressure_systolic": ("sbp", "mmHg"),
      "sbp": ("sbp", "mmHg"),
      "blood_pressure_diastolic": ("dbp", "mmHg"),
      "dbp": ("dbp", "mmHg"),
  }

  # Format A: Health Auto Export { data: { metrics: [ { name, units, data: [...] } ] } }
  hae_metrics = ((payload.get("data") or {}).get("metrics")) if isinstance(payload.get("data"), dict) else None
  if isinstance(hae_metrics, list):
    daily_steps: dict[str, float] = defaultdict(float)
    daily_exercise: dict[str, float] = defaultdict(float)
    daily_pulse: dict[str, list[float]] = defaultdict(list)

    for m in hae_metrics:
      mname = str(m.get("name") or "").lower().strip()
      units = str(m.get("units") or "").strip()
      units_l = units.lower()
      for pt in m.get("data") or []:
        if not isinstance(pt, dict):
          continue
        dt = str(pt.get("date") or pt.get("sleepStart") or datetime.now().isoformat(timespec="seconds")).replace(" ", "T")[:19]
        day = dt[:10]
        if mname in ("blood_pressure", "bloodpressure"):
          sys_v = pt.get("systolic", pt.get("Systolic"))
          dia_v = pt.get("diastolic", pt.get("Diastolic"))
          if sys_v is not None:
            out.append({"recorded_at": dt, "metric_type": "sbp", "value": float(sys_v), "unit": "mmHg", "context": "Apple Health", "source": "apple_health"})
          if dia_v is not None:
            out.append({"recorded_at": dt, "metric_type": "dbp", "value": float(dia_v), "unit": "mmHg", "context": "Apple Health", "source": "apple_health"})
          continue
        mapped = name_map.get(mname)
        if not mapped:
          continue
        mtype, def_unit = mapped
        if mtype == "sleep_min":
          qty = pt.get("totalSleep", pt.get("asleep", pt.get("qty", pt.get("value"))))
        elif mtype == "pulse":
          qty = pt.get("Avg", pt.get("avg", pt.get("qty", pt.get("value"))))
        else:
          qty = pt.get("qty", pt.get("Avg", pt.get("avg", pt.get("value"))))
        if qty is None:
          continue
        try:
          val = float(qty)
        except (ValueError, TypeError):
          continue

        if mtype == "fpg" and units_l == "mg/dl":
          val = round(val / 18.0, 2)
          units_out = "mmol/L"
        elif mtype == "weight" and units_l in ("lb", "lbs"):
          val = round(val * 0.453592, 2)
          units_out = "kg"
        elif mtype == "sleep_min":
          if units_l in ("hr", "hours", "h") or (not units_l and val <= 24):
            val = round(val * 60, 0)
          units_out = "min"
        else:
          units_out = units or def_unit

        # Aggregate high-frequency Apple Watch metrics per day to keep SQLite fast & clean
        if mtype == "steps":
          daily_steps[day] += val
          continue
        if mtype == "exercise_min":
          daily_exercise[day] += val
          continue
        if mtype == "pulse":
          daily_pulse[day].append(val)
          continue

        out.append({"recorded_at": dt, "metric_type": mtype, "value": round(val, 2), "unit": units_out, "context": str(pt.get("context") or "Apple Health"), "source": "apple_health"})

    for day, total in daily_steps.items():
      out.append({"recorded_at": f"{day}T23:59:00", "metric_type": "steps", "value": round(total, 0), "unit": "步", "context": "Apple Health 日汇总", "source": "apple_health"})
    for day, total in daily_exercise.items():
      out.append({"recorded_at": f"{day}T23:59:00", "metric_type": "exercise_min", "value": round(total, 1), "unit": "min", "context": "Apple Health 日汇总", "source": "apple_health"})
    for day, vals in daily_pulse.items():
      out.append({"recorded_at": f"{day}T12:00:00", "metric_type": "pulse", "value": round(sum(vals) / len(vals), 1), "unit": "bpm", "context": "Apple Health 日均值", "source": "apple_health"})
    return out

  # Format B: Simple iOS Shortcuts { metrics: [...] } or single object
  items = payload.get("metrics") if isinstance(payload.get("metrics"), list) else [payload]
  for item in items:
    if not isinstance(item, dict):
      continue
    raw_type = str(item.get("metric_type") or item.get("type") or "").lower().strip()
    mapped = name_map.get(raw_type)
    mtype = mapped[0] if mapped else raw_type
    if not mtype or item.get("value") is None:
      continue
    dt = str(item.get("recorded_at") or item.get("date") or datetime.now().isoformat(timespec="seconds")).replace(" ", "T")[:19]
    out.append({
        "recorded_at": dt,
        "metric_type": mtype,
        "value": float(item["value"]),
        "unit": str(item.get("unit") or (mapped[1] if mapped else "")),
        "context": str(item.get("context") or "快捷指令同步"),
        "source": "apple_health",
    })
  return out


def _origin_allowed(origin: str | None) -> bool:
  if not origin:
    return False
  if origin in ALLOWED_ORIGINS:
    return True
  if ALLOW_LOCAL_ORIGINS and re.match(r"^http://(127\.0\.0\.1|localhost)(:\d+)?$", origin):
    return True
  return False


class Handler(BaseHTTPRequestHandler):
  def log_message(self, format, *args):
    pass

  def _cors_headers(self):
    origin = self.headers.get("Origin")
    if _origin_allowed(origin):
      self.send_header("Access-Control-Allow-Origin", origin)
      self.send_header("Vary", "Origin")
      self.send_header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
      self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, Client-Id, Device-Key, X-Health-Token")
      self.send_header("Access-Control-Expose-Headers", "Content-Disposition, Content-Type")

  def send_json(self, status: int, value):
    body = b"" if status == 204 else json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    self.send_response(status)
    self._cors_headers()
    self.send_header("Cache-Control", "no-store")
    self.send_header("Content-Type", "application/json; charset=utf-8")
    self.send_header("Content-Length", str(len(body)))
    self.end_headers()
    self.wfile.write(body)

  def send_bytes(self, status: int, body: bytes, content_type: str, filename: str = ""):
    self.send_response(status)
    self._cors_headers()
    self.send_header("Cache-Control", "private, no-store")
    self.send_header("Content-Type", content_type)
    if filename:
      encoded = urllib.parse.quote(filename)
      self.send_header("Content-Disposition", f"inline; filename*=UTF-8''{encoded}")
    self.send_header("Content-Length", str(len(body)))
    self.end_headers()
    self.wfile.write(body)

  def read_json_body(self, max_bytes: int = MAX_BODY):
    try:
      length = int(self.headers.get("Content-Length", "0"))
    except ValueError:
      return None
    if not 0 < length <= max_bytes:
      return None
    try:
      raw = self.rfile.read(length)
      if (self.headers.get("Content-Encoding") or "").lower().strip() == "gzip" or raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
      return json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError, OSError):
      return None

  def require_user(self):
    auth = authenticate_alist(
        self.headers.get("Authorization", ""),
        self.headers.get("Client-Id", ""),
        self.headers.get("Device-Key", ""),
    )
    if auth is None:
      self.send_json(401, {"error": "authentication_failed"})
    return auth

  def do_OPTIONS(self):
    self.send_json(204, {})

  def do_GET(self):
    parsed = urlparse(self.path)
    path = parsed.path
    qs = parse_qs(parsed.query)

    if path == "/health/v1/healthz":
      return self.send_json(200, {"ok": True, "service": "garden-health-api"})

    user = self.require_user()
    if user is None:
      return
    user_id, username, is_admin = user

    if path == "/health/v1/bootstrap":
      with connect(DB_PATH) as db:
        data = build_bootstrap(db, user_id, username, is_admin)
      return self.send_json(200, data)

    if path == "/health/v1/diary":
      target_date = _valid_iso_date(qs.get("date", [date.today().isoformat()])[0])
      with connect(DB_PATH) as db:
        ensure_user_initialized(db, user_id, username)
        data = build_diary(db, user_id, target_date)
      return self.send_json(200, data)

    if path == "/health/v1/export":
      fmt = (qs.get("format", ["json"])[0] or "json").lower()
      with connect(DB_PATH) as db:
        data = build_bootstrap(db, user_id, username, is_admin)
      if fmt == "csv":
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(["类型", "日期", "分类", "指标", "代码", "数值", "文本", "单位", "参考范围", "状态", "机构/来源", "备注"])
        with connect(DB_PATH) as db:
          for r in db.execute("SELECT * FROM lab_results WHERE user_id=? ORDER BY year ASC, checkup_date ASC", (user_id,)):
            writer.writerow(["体检检验", r["checkup_date"], r["category"], r["indicator_cn"], r["indicator_code"], r["value_num"], r["value_text"], r["unit"], r["ref_range"], r["abnormal_flag"], r["institution"], r["notes"]])
          for v in db.execute("SELECT * FROM vitals_daily WHERE user_id=? ORDER BY recorded_at ASC", (user_id,)):
            writer.writerow(["日常体征", v["recorded_at"], "日常监测", v["metric_type"], v["metric_type"], v["value"], "", v["unit"], "", v["context"], v["source"], v["note"]])
        body = ("\ufeff" + buf.getvalue()).encode("utf-8")
        return self.send_bytes(200, body, "text/csv; charset=utf-8", f"ai-health-export-{date.today().isoformat()}.csv")
      body = json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")
      return self.send_bytes(200, body, "application/json; charset=utf-8", f"ai-health-backup-{date.today().isoformat()}.json")

    m_file = re.fullmatch(r"/health/v1/files/(\d+)", path)
    if m_file:
      file_id = int(m_file.group(1))
      with connect(DB_PATH) as db:
        row = db.execute("SELECT * FROM report_files WHERE id=? AND user_id=?", (file_id, user_id)).fetchone()
      if not row:
        return self.send_json(404, {"error": "file_not_found"})
      user_root = (FILES_ROOT / str(user_id)).resolve()
      target = (user_root / row["rel_path"]).resolve()
      if not str(target).startswith(str(user_root) + os.sep) or not target.is_file():
        return self.send_json(404, {"error": "file_missing_on_disk"})
      render = (qs.get("render", [""])[0] or "").lower()
      ext = target.suffix.lower()
      if render == "html" and ext == ".docx":
        return self.send_bytes(200, _render_docx_as_html(target, row["orig_name"]), "text/html; charset=utf-8")
      if render == "html" and ext == ".mht":
        return self.send_bytes(200, _render_mht_as_html(target), "text/html; charset=utf-8")
      mime = row["mime_type"] or mimetypes.guess_type(target.name)[0] or "application/octet-stream"
      return self.send_bytes(200, target.read_bytes(), mime, row["orig_name"])

    return self.send_json(404, {"error": "not_found"})

  def do_POST(self):
    parsed = urlparse(self.path)
    path = parsed.path

    # Dedicated Apple Health Webhook authenticated by per-user Bearer token
    if path == "/health/v1/webhook/apple-health":
      auth_hdr = self.headers.get("Authorization", "")
      token = auth_hdr[7:].strip() if auth_hdr.lower().startswith("bearer ") else self.headers.get("X-Health-Token", "").strip()
      if not token:
        return self.send_json(401, {"error": "missing_webhook_token"})
      payload = self.read_json_body(max_bytes=MAX_WEBHOOK_BODY)
      if not isinstance(payload, dict):
        return self.send_json(400, {"error": "invalid_json"})
      with connect(DB_PATH) as db:
        row = db.execute("SELECT user_id FROM user_settings WHERE webhook_token=?", (token,)).fetchone()
        if not row:
          return self.send_json(401, {"error": "invalid_webhook_token"})
        uid = row["user_id"]
        records = _parse_apple_health_payload(payload)
        ts = now_ms()
        if records:
          db.executemany(
              """INSERT OR REPLACE INTO vitals_daily
                 (user_id, recorded_at, metric_type, value, unit, context, source, note, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, '', ?)""",
              [(uid, rec["recorded_at"], rec["metric_type"], rec["value"], rec["unit"], rec["context"], rec["source"], ts) for rec in records],
          )
        db.execute("UPDATE user_settings SET last_apple_sync_at=?, updated_at=? WHERE user_id=?", (ts, ts, uid))
      return self.send_json(200, {"ok": True, "ingested": len(records), "synced_at": ts})

    user = self.require_user()
    if user is None:
      return
    user_id, username, is_admin = user
    data = self.read_json_body()
    if data is None:
      return self.send_json(400, {"error": "invalid_json"})
    ts = now_ms()
    today_str = date.today().isoformat()

    if path == "/health/v1/vitals":
      items = data.get("items") if isinstance(data.get("items"), list) else [data]
      saved = 0
      with connect(DB_PATH) as db:
        ensure_user_initialized(db, user_id, username)
        for item in items:
          mtype = str(item.get("metric_type") or "").strip()
          if not mtype or item.get("value") is None:
            continue
          val = float(item["value"])
          rec_at = str(item.get("recorded_at") or datetime.now().isoformat(timespec="seconds"))[:19]
          unit = str(item.get("unit") or "").strip()
          ctx = str(item.get("context") or "自录").strip()
          note = str(item.get("note") or "").strip()
          db.execute(
              """INSERT OR REPLACE INTO vitals_daily
                 (user_id, recorded_at, metric_type, value, unit, context, source, note, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, 'manual', ?, ?)""",
              (user_id, rec_at, mtype, val, unit, ctx, note, ts),
          )
          saved += 1
      return self.send_json(200, {"ok": True, "saved": saved})

    if path == "/health/v1/tags":
      log_date = str(data.get("log_date") or today_str)[:10]
      with connect(DB_PATH) as db:
        ensure_user_initialized(db, user_id, username)
        existing = db.execute("SELECT * FROM daily_tags_symptoms WHERE user_id=? AND log_date=?", (user_id, log_date)).fetchone()
        tags = data["tags"] if isinstance(data.get("tags"), list) else (safe_json_loads(existing["tags_json"], []) if existing else [])
        energy = int(data.get("energy_score", existing["energy_score"] if existing else 4))
        sleep = int(data.get("sleep_score", existing["sleep_score"] if existing else 4))
        comfort = int(data.get("comfort_score", existing["comfort_score"] if existing else 5))
        note = str(data.get("symptom_note", existing["symptom_note"] if existing else ""))
        db.execute(
            """INSERT INTO daily_tags_symptoms (user_id, log_date, tags_json, energy_score, sleep_score, comfort_score, symptom_note, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(user_id, log_date) DO UPDATE SET
                 tags_json=excluded.tags_json, energy_score=excluded.energy_score,
                 sleep_score=excluded.sleep_score, comfort_score=excluded.comfort_score,
                 symptom_note=excluded.symptom_note, updated_at=excluded.updated_at""",
            (user_id, log_date, json.dumps(tags, ensure_ascii=False), energy, sleep, comfort, note, ts),
        )
      return self.send_json(200, {"ok": True, "tags": tags, "energy_score": energy, "sleep_score": sleep, "comfort_score": comfort, "symptom_note": note})

    if path == "/health/v1/todos":
      title = str(data.get("title") or "").strip()
      if not title:
        return self.send_json(400, {"error": "title_required"})
      with connect(DB_PATH) as db:
        cur = db.execute(
            "INSERT INTO todos(user_id, log_date, title, subtitle, done, kind, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
            (user_id, str(data.get("log_date") or today_str)[:10], title, str(data.get("subtitle") or ""), str(data.get("kind") or "daily"), ts),
        )
      return self.send_json(200, {"ok": True, "id": cur.lastrowid})

    if path == "/health/v1/meals/analyze":
      res = analyze_meal(
          str(data.get("description") or ""),
          str(data.get("image_base64") or ""),
          str(data.get("mime_type") or "image/jpeg"),
      )
      return self.send_json(200, res)

    if path == "/health/v1/meals":
      title = str(data.get("title") or "").strip()
      if not title:
        return self.send_json(400, {"error": "title_required"})
      photo_file_id = None
      img_b64 = str(data.get("image_base64") or "").strip()
      if img_b64:
        raw_bytes = base64.b64decode(img_b64)
        ext = ".jpg" if "jpeg" in str(data.get("mime_type") or "jpeg") else ".png"
        rel = f"meals/{today_str}-{ts}{ext}"
        dest = (FILES_ROOT / str(user_id) / rel).resolve()
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(raw_bytes)
        with connect(DB_PATH) as db:
          cur = db.execute(
              "INSERT INTO report_files(user_id, report_id, rel_path, orig_name, mime_type, size_bytes, category, year, created_at) VALUES (?, NULL, ?, ?, ?, ?, 'meal_photo', ?, ?)",
              (user_id, rel, Path(rel).name, str(data.get("mime_type") or "image/jpeg"), len(raw_bytes), date.today().year, ts),
          )
          photo_file_id = cur.lastrowid

      carbs = float(data.get("est_carbs_g", 40))
      protein = float(data.get("est_protein_g", 20))
      fat = float(data.get("est_fat_g", 12))
      kcal = float(data.get("est_kcal", 420))
      ppg = float(data["ppg_2h"]) if data.get("ppg_2h") not in (None, "") else None
      score = _calc_meal_score(carbs, ppg)
      remind_at = ts + 2 * 3600 * 1000 if data.get("enable_reminder", True) else None
      eaten_at = str(data.get("eaten_at") or datetime.now().isoformat(timespec="minutes")).replace(" ", "T")[:16]
      with connect(DB_PATH) as db:
        cur = db.execute(
            """INSERT INTO meals_logs
               (user_id, eaten_at, meal_type, title, photo_file_id, ai_summary,
                est_carbs_g, est_protein_g, est_fat_g, est_kcal, ppg_2h, meal_score, remind_at, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (user_id, eaten_at, str(data.get("meal_type") or "正餐"), title, photo_file_id, str(data.get("ai_summary") or ""), carbs, protein, fat, kcal, ppg, score, remind_at, ts),
        )
        if ppg is not None:
          db.execute(
              "INSERT OR REPLACE INTO vitals_daily(user_id, recorded_at, metric_type, value, unit, context, source, note, created_at) VALUES (?, ?, 'ppg_2h', ?, 'mmol/L', '餐后2h', 'meal', ?, ?)",
              (user_id, eaten_at + ":00", ppg, title, ts),
          )
      return self.send_json(200, {"ok": True, "id": cur.lastrowid, "meal_score": score, "remind_at": remind_at})

    if path == "/health/v1/meds":
      name = str(data.get("name") or "").strip()
      if not name:
        return self.send_json(400, {"error": "name_required"})
      with connect(DB_PATH) as db:
        cur = db.execute(
            "INSERT INTO medications(user_id, name, dose, schedule_time, remaining_units, total_units, warn_days, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (user_id, name, str(data.get("dose") or ""), str(data.get("schedule_time") or "每日一次"), int(data.get("remaining_units", 30)), int(data.get("total_units", 30)), int(data.get("warn_days", 7)), str(data.get("notes") or ""), ts),
        )
      return self.send_json(200, {"ok": True, "id": cur.lastrowid})

    m_med_toggle = re.fullmatch(r"/health/v1/meds/(\d+)/toggle", path)
    if m_med_toggle:
      med_id = int(m_med_toggle.group(1))
      side_effect = str(data.get("side_effect_note") or "")
      log_date = _valid_iso_date(data.get("log_date") or today_str)
      with connect(DB_PATH) as db:
        med = db.execute("SELECT * FROM medications WHERE id=? AND user_id=?", (med_id, user_id)).fetchone()
        if not med:
          return self.send_json(404, {"error": "med_not_found"})
        existing = db.execute("SELECT * FROM medication_logs WHERE user_id=? AND med_id=? AND log_date=?", (user_id, med_id, log_date)).fetchone()
        if existing and existing["status"] == "taken":
          db.execute("DELETE FROM medication_logs WHERE id=?", (existing["id"],))
          new_rem = min(med["total_units"], med["remaining_units"] + 1)
          taken = False
        else:
          db.execute(
              "INSERT OR REPLACE INTO medication_logs(user_id, med_id, log_date, taken_at, status, side_effect_note) VALUES (?, ?, ?, ?, 'taken', ?)",
              (user_id, med_id, log_date, ts, side_effect),
          )
          new_rem = max(0, med["remaining_units"] - 1)
          taken = True
        db.execute("UPDATE medications SET remaining_units=? WHERE id=?", (new_rem, med_id))
      return self.send_json(200, {"ok": True, "log_date": log_date, "taken_today": taken, "taken_on_date": taken, "remaining_units": new_rem})

    if path == "/health/v1/rechecks":
      title = str(data.get("title") or "").strip()
      if not title:
        return self.send_json(400, {"error": "title_required"})
      with connect(DB_PATH) as db:
        cur = db.execute(
            "INSERT INTO recheck_items(user_id, title, category, interval_days, due_label, notes) VALUES (?, ?, ?, ?, ?, ?)",
            (user_id, title, str(data.get("category") or "专科复查"), int(data.get("interval_days", 90)), str(data.get("due_label") or "建议复查"), str(data.get("notes") or "")),
        )
      return self.send_json(200, {"ok": True, "id": cur.lastrowid})

    if path == "/health/v1/labs/ocr":
      res = ocr_lab_report(
          str(data.get("raw_text") or ""),
          str(data.get("image_base64") or ""),
          str(data.get("mime_type") or "image/jpeg"),
          str(data.get("filename") or ""),
      )
      return self.send_json(200, res)

    if path == "/health/v1/labs":
      items = data.get("items") if isinstance(data.get("items"), list) else [data]
      cdate = str(data.get("checkup_date") or today_str)[:16]
      inst = str(data.get("institution") or "门诊复查").strip()
      yr_m = re.search(r"(19\d{2}|20\d{2})", cdate)
      yr = int(yr_m.group(1)) if yr_m else date.today().year
      report_id = None
      file_b64 = str(data.get("file_base64") or "").strip()
      fname = str(data.get("filename") or "").strip()
      with connect(DB_PATH) as db:
        ensure_user_initialized(db, user_id, username)
        summary = "、".join(f"{it.get('indicator_code') or it.get('indicator_cn')} {it.get('value_num') or it.get('value_text')}" for it in items[:5])
        if file_b64 or len(items) >= 1:
          cur = db.execute(
              "INSERT INTO report_archive(user_id, checkup_date, year, institution, title, summary, status, orig_filenames, created_at) VALUES (?, ?, ?, ?, ?, ?, '已录入', ?, ?)",
              (user_id, cdate, yr, inst, f"{cdate} · {inst}", summary or "手工/OCR 校对录入", fname, ts),
          )
          report_id = cur.lastrowid
        if file_b64 and fname:
          safe_name = re.sub(r"[^\w.\u4e00-\u9fff-]+", "_", Path(fname).name)
          rel = f"uploads/{yr}/{ts}-{safe_name}"
          dest = (FILES_ROOT / str(user_id) / rel).resolve()
          dest.parent.mkdir(parents=True, exist_ok=True)
          raw_bytes = base64.b64decode(file_b64)
          dest.write_bytes(raw_bytes)
          db.execute(
              "INSERT INTO report_files(user_id, report_id, rel_path, orig_name, mime_type, size_bytes, category, year, created_at) VALUES (?, ?, ?, ?, ?, ?, '门诊上传', ?, ?)",
              (user_id, report_id, rel, fname, str(data.get("mime_type") or "application/octet-stream"), len(raw_bytes), yr, ts),
          )
        saved = 0
        for it in items:
          cn = str(it.get("indicator_cn") or "").strip()
          code = str(it.get("indicator_code") or cn).strip()
          if not cn:
            continue
          val_num = float(it["value_num"]) if it.get("value_num") not in (None, "") else None
          cat = str(it.get("category") or "其他").strip()
          db.execute(
              """INSERT INTO lab_results
                 (user_id, source_record_id, checkup_date, year, institution, category, system_group,
                  indicator_cn, indicator_code, value_num, value_text, unit, ref_range, abnormal_flag,
                  notes, report_id, source, created_at)
                 VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ocr', ?)""",
              (user_id, cdate, yr, inst, cat, map_system_group(cat), cn, code, val_num, str(it.get("value_text") or ""), str(it.get("unit") or ""), str(it.get("ref_range") or ""), str(it.get("abnormal_flag") or "正常"), str(it.get("notes") or ""), report_id, ts),
          )
          saved += 1
      return self.send_json(200, {"ok": True, "saved": saved, "report_id": report_id})

    if path == "/health/v1/interventions":
      label = str(data.get("label") or "").strip()
      ev_date = str(data.get("event_date") or today_str)[:10]
      if not label:
        return self.send_json(400, {"error": "label_required"})
      with connect(DB_PATH) as db:
        cur = db.execute(
            "INSERT INTO interventions(user_id, event_date, label, category, notes, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (user_id, ev_date, label, str(data.get("category") or "lifestyle"), str(data.get("notes") or ""), ts),
        )
      return self.send_json(200, {"ok": True, "id": cur.lastrowid})

    if path == "/health/v1/experiments":
      title = str(data.get("title") or "").strip()
      if not title:
        return self.send_json(400, {"error": "title_required"})
      with connect(DB_PATH) as db:
        cur = db.execute(
            "INSERT INTO experiments(user_id, title, hypothesis, target_metric, start_date, duration_days, status, days_json, created_at) VALUES (?, ?, ?, ?, ?, ?, 'active', '[]', ?)",
            (user_id, title, str(data.get("hypothesis") or ""), str(data.get("target_metric") or "ppg_2h"), str(data.get("start_date") or today_str)[:10], int(data.get("duration_days", 7)), ts),
        )
      return self.send_json(200, {"ok": True, "id": cur.lastrowid})

    if path == "/health/v1/ai/chat":
      q = str(data.get("question") or "").strip()
      if not q:
        return self.send_json(400, {"error": "question_required"})
      with connect(DB_PATH) as db:
        snapshot = build_bootstrap(db, user_id, username, is_admin)
        history = snapshot.get("ai_messages") or []
        ans = answer_health_question(q, snapshot, history)
        db.execute("INSERT INTO ai_messages(user_id, role, content, citations_json, created_at) VALUES (?, 'user', ?, '[]', ?)", (user_id, q, ts))
        db.execute(
            "INSERT INTO ai_messages(user_id, role, content, citations_json, created_at) VALUES (?, 'ai', ?, ?, ?)",
            (user_id, ans["reply"], json.dumps(ans.get("citations") or [], ensure_ascii=False), ts + 1),
        )
      return self.send_json(200, ans)

    if path == "/health/v1/webhook/rotate":
      new_token = secrets.token_urlsafe(32)
      with connect(DB_PATH) as db:
        ensure_user_initialized(db, user_id, username)
        db.execute("UPDATE user_settings SET webhook_token=?, updated_at=? WHERE user_id=?", (new_token, ts, user_id))
      return self.send_json(200, {"ok": True, "webhook_token": new_token})

    if path == "/health/v1/import/csv":
      csv_text = str(data.get("csv_text") or "")
      if not csv_text.strip():
        return self.send_json(400, {"error": "empty_csv"})
      reader = csv.DictReader(io.StringIO(csv_text.lstrip("\ufeff")))
      imported = 0
      with connect(DB_PATH) as db:
        ensure_user_initialized(db, user_id, username)
        for row in reader:
          if "Indicator_CN" in row or "指标" in row:
            cn = (row.get("Indicator_CN") or row.get("指标") or "").strip()
            if not cn:
              continue
            code = (row.get("Indicator_Code") or row.get("代码") or cn).strip()
            cdate = (row.get("Checkup_Date") or row.get("日期") or today_str).strip()
            yr_m = re.search(r"(19\d{2}|20\d{2})", cdate)
            yr = int(yr_m.group(1)) if yr_m else date.today().year
            v_raw = (row.get("Value_Num") or row.get("数值") or "").strip()
            v_num = float(v_raw) if v_raw else None
            cat = (row.get("Category") or row.get("分类") or "其他").strip()
            db.execute(
                """INSERT INTO lab_results(user_id, source_record_id, checkup_date, year, institution, category, system_group,
                   indicator_cn, indicator_code, value_num, value_text, unit, ref_range, abnormal_flag, notes, source, created_at)
                   VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'csv_import', ?)""",
                (user_id, cdate, yr, (row.get("Institution") or row.get("机构/来源") or "").strip(), cat, map_system_group(cat), cn, code, v_num, (row.get("Value_Text") or "").strip(), (row.get("Unit") or row.get("单位") or "").strip(), (row.get("Ref_Range") or row.get("参考范围") or "").strip(), (row.get("Abnormal_Flag") or row.get("状态") or "正常").strip(), (row.get("Notes") or row.get("备注") or "").strip(), ts),
            )
            imported += 1
          elif "Value" in row and "Date" in row:
            val = float(row["Value"])
            rec_at = f"{row['Date'].strip()}T{(row.get('Time') or '08:30:00').strip()}"
            hk = row.get("HealthKit_Type", "")
            mt = "fpg" if "Glucose" in hk else ("sbp" if "Systolic" in hk else ("dbp" if "Diastolic" in hk else ("weight" if "BodyMass" in hk and "Index" not in hk else "other")))
            db.execute(
                "INSERT OR REPLACE INTO vitals_daily(user_id, recorded_at, metric_type, value, unit, context, source, note, created_at) VALUES (?, ?, ?, ?, ?, 'CSV导入', 'csv_import', ?, ?)",
                (user_id, rec_at, mt, val, (row.get("Unit") or "").strip(), (row.get("Note") or "").strip(), ts),
            )
            imported += 1
      return self.send_json(200, {"ok": True, "imported": imported})

    return self.send_json(404, {"error": "not_found"})

  def do_PATCH(self):
    parsed = urlparse(self.path)
    path = parsed.path
    user = self.require_user()
    if user is None:
      return
    user_id, _, _ = user
    data = self.read_json_body()
    if data is None:
      return self.send_json(400, {"error": "invalid_json"})

    m_lab = re.fullmatch(r"/health/v1/labs/(\d+)", path)
    if m_lab:
      lid = int(m_lab.group(1))
      with connect(DB_PATH) as db:
        row = db.execute("SELECT * FROM lab_results WHERE id=? AND user_id=?", (lid, user_id)).fetchone()
        if not row:
          return self.send_json(404, {"error": "lab_not_found"})
        cdate = str(data.get("checkup_date", row["checkup_date"])).strip()
        yr_m = re.search(r"(19\d{2}|20\d{2})", cdate)
        yr = int(yr_m.group(1)) if yr_m else int(row["year"] or 0)
        val_raw = data.get("value_num", row["value_num"])
        val_num = float(val_raw) if val_raw not in (None, "") else None
        db.execute(
            """UPDATE lab_results
               SET checkup_date=?, year=?, institution=?, value_num=?, value_text=?,
                   unit=?, ref_range=?, abnormal_flag=?, notes=?
               WHERE id=? AND user_id=?""",
            (
                cdate,
                yr,
                str(data.get("institution", row["institution"])).strip(),
                val_num,
                str(data.get("value_text", row["value_text"])).strip(),
                str(data.get("unit", row["unit"])).strip(),
                str(data.get("ref_range", row["ref_range"])).strip(),
                str(data.get("abnormal_flag", row["abnormal_flag"])).strip(),
                str(data.get("notes", row["notes"])).strip(),
                lid,
                user_id,
            ),
        )
      return self.send_json(200, {"ok": True, "id": lid})

    m_vital = re.fullmatch(r"/health/v1/vitals/(\d+)", path)
    if m_vital:
      vid = int(m_vital.group(1))
      with connect(DB_PATH) as db:
        row = db.execute("SELECT * FROM vitals_daily WHERE id=? AND user_id=?", (vid, user_id)).fetchone()
        if not row:
          return self.send_json(404, {"error": "vital_not_found"})
        rec_at = str(data.get("recorded_at", row["recorded_at"])).strip().replace(" ", "T")[:19]
        val = float(data.get("value", row["value"]))
        unit = str(data.get("unit", row["unit"])).strip()
        ctx = str(data.get("context", row["context"])).strip()
        note = str(data.get("note", row["note"])).strip()
        db.execute(
            "UPDATE vitals_daily SET recorded_at=?, value=?, unit=?, context=?, note=? WHERE id=? AND user_id=?",
            (rec_at, val, unit, ctx, note, vid, user_id),
        )
      return self.send_json(200, {"ok": True, "id": vid})

    m_meal = re.fullmatch(r"/health/v1/meals/(\d+)", path)
    if m_meal:
      mid = int(m_meal.group(1))
      with connect(DB_PATH) as db:
        row = db.execute("SELECT * FROM meals_logs WHERE id=? AND user_id=?", (mid, user_id)).fetchone()
        if not row:
          return self.send_json(404, {"error": "meal_not_found"})
        title = str(data.get("title", row["title"])).strip() or row["title"]
        meal_type = str(data.get("meal_type", row["meal_type"])).strip() or row["meal_type"]
        eaten_at = str(data.get("eaten_at", row["eaten_at"])).strip().replace(" ", "T")[:16]
        carbs = float(data.get("est_carbs_g", row["est_carbs_g"]))
        protein = float(data.get("est_protein_g", row["est_protein_g"]))
        fat = float(data.get("est_fat_g", row["est_fat_g"]))
        kcal = float(data.get("est_kcal", row["est_kcal"]))
        ppg_raw = data.get("ppg_2h", row["ppg_2h"])
        ppg = float(ppg_raw) if ppg_raw not in (None, "") else None
        ai_summary = str(data.get("ai_summary", row["ai_summary"])).strip()
        score = _calc_meal_score(carbs, ppg)
        db.execute(
            """UPDATE meals_logs
               SET eaten_at=?, meal_type=?, title=?, ai_summary=?,
                   est_carbs_g=?, est_protein_g=?, est_fat_g=?, est_kcal=?,
                   ppg_2h=?, meal_score=?
               WHERE id=? AND user_id=?""",
            (eaten_at, meal_type, title, ai_summary, carbs, protein, fat, kcal, ppg, score, mid, user_id),
        )
        if ppg is not None:
          db.execute(
              "INSERT OR REPLACE INTO vitals_daily(user_id, recorded_at, metric_type, value, unit, context, source, note, created_at) VALUES (?, ?, 'ppg_2h', ?, 'mmol/L', '餐后2h', 'meal', ?, ?)",
              (user_id, eaten_at + ":00", ppg, title, now_ms()),
          )
      return self.send_json(200, {"ok": True, "id": mid, "meal_score": score})

    m_med_log = re.fullmatch(r"/health/v1/meds/(\d+)/log", path)
    if m_med_log:
      med_id = int(m_med_log.group(1))
      log_date = _valid_iso_date(data.get("log_date"))
      note = str(data.get("side_effect_note") or "").strip()
      with connect(DB_PATH) as db:
        med = db.execute("SELECT * FROM medications WHERE id=? AND user_id=?", (med_id, user_id)).fetchone()
        if not med:
          return self.send_json(404, {"error": "med_not_found"})
        existing = db.execute("SELECT * FROM medication_logs WHERE user_id=? AND med_id=? AND log_date=?", (user_id, med_id, log_date)).fetchone()
        if existing:
          db.execute("UPDATE medication_logs SET side_effect_note=? WHERE id=?", (note, existing["id"]))
        else:
          db.execute(
              "INSERT INTO medication_logs(user_id, med_id, log_date, taken_at, status, side_effect_note) VALUES (?, ?, ?, ?, 'taken', ?)",
              (user_id, med_id, log_date, now_ms(), note),
          )
          new_rem = max(0, med["remaining_units"] - 1)
          db.execute("UPDATE medications SET remaining_units=? WHERE id=?", (new_rem, med_id))
      return self.send_json(200, {"ok": True, "log_date": log_date})

    m_todo = re.fullmatch(r"/health/v1/todos/(\d+)", path)
    if m_todo:
      tid = int(m_todo.group(1))
      with connect(DB_PATH) as db:
        db.execute("UPDATE todos SET done=? WHERE id=? AND user_id=?", (1 if data.get("done") else 0, tid, user_id))
      return self.send_json(200, {"ok": True})

    m_recheck = re.fullmatch(r"/health/v1/rechecks/(\d+)", path)
    if m_recheck:
      rid = int(m_recheck.group(1))
      done = 1 if data.get("done") else 0
      with connect(DB_PATH) as db:
        db.execute("UPDATE recheck_items SET done=?, last_done_date=? WHERE id=? AND user_id=?", (done, date.today().isoformat() if done else "", rid, user_id))
      return self.send_json(200, {"ok": True})

    m_med = re.fullmatch(r"/health/v1/meds/(\d+)", path)
    if m_med:
      mid = int(m_med.group(1))
      with connect(DB_PATH) as db:
        if "remaining_units" in data:
          db.execute("UPDATE medications SET remaining_units=? WHERE id=? AND user_id=?", (int(data["remaining_units"]), mid, user_id))
        if "active" in data:
          db.execute("UPDATE medications SET active=? WHERE id=? AND user_id=?", (1 if data["active"] else 0, mid, user_id))
      return self.send_json(200, {"ok": True})

    m_exp = re.fullmatch(r"/health/v1/experiments/(\d+)", path)
    if m_exp:
      eid = int(m_exp.group(1))
      with connect(DB_PATH) as db:
        row = db.execute("SELECT * FROM experiments WHERE id=? AND user_id=?", (eid, user_id)).fetchone()
        if not row:
          return self.send_json(404, {"error": "experiment_not_found"})
        days = safe_json_loads(row["days_json"], [])
        if "add_day" in data and isinstance(data["add_day"], dict):
          d = data["add_day"]
          days = [x for x in days if x.get("date") != d.get("date")]
          days.append({"date": str(d.get("date") or date.today().isoformat())[:10], "arm": str(d.get("arm") or "experiment"), "value": float(d["value"])})
          days.sort(key=lambda x: x["date"])
        status = str(data.get("status") or row["status"])
        db.execute("UPDATE experiments SET days_json=?, status=? WHERE id=? AND user_id=?", (json.dumps(days, ensure_ascii=False), status, eid, user_id))
      return self.send_json(200, {"ok": True, "days": days, "status": status})

    return self.send_json(404, {"error": "not_found"})

  def do_DELETE(self):
    parsed = urlparse(self.path)
    path = parsed.path
    user = self.require_user()
    if user is None:
      return
    user_id, _, _ = user

    if path == "/health/v1/ai/chat":
      with connect(DB_PATH) as db:
        db.execute("DELETE FROM ai_messages WHERE user_id=?", (user_id,))
      return self.send_json(200, {"ok": True})

    m_l = re.fullmatch(r"/health/v1/labs/(\d+)", path)
    if m_l:
      with connect(DB_PATH) as db:
        cur = db.execute("DELETE FROM lab_results WHERE id=? AND user_id=?", (int(m_l.group(1)), user_id))
        if cur.rowcount == 0:
          return self.send_json(404, {"error": "lab_not_found"})
      return self.send_json(200, {"ok": True})

    m_v = re.fullmatch(r"/health/v1/vitals/(\d+)", path)
    if m_v:
      with connect(DB_PATH) as db:
        cur = db.execute("DELETE FROM vitals_daily WHERE id=? AND user_id=?", (int(m_v.group(1)), user_id))
        if cur.rowcount == 0:
          return self.send_json(404, {"error": "vital_not_found"})
      return self.send_json(200, {"ok": True})

    m_meal_del = re.fullmatch(r"/health/v1/meals/(\d+)", path)
    if m_meal_del:
      with connect(DB_PATH) as db:
        cur = db.execute("DELETE FROM meals_logs WHERE id=? AND user_id=?", (int(m_meal_del.group(1)), user_id))
        if cur.rowcount == 0:
          return self.send_json(404, {"error": "meal_not_found"})
      return self.send_json(200, {"ok": True})

    m_todo_del = re.fullmatch(r"/health/v1/todos/(\d+)", path)
    if m_todo_del:
      with connect(DB_PATH) as db:
        cur = db.execute("DELETE FROM todos WHERE id=? AND user_id=?", (int(m_todo_del.group(1)), user_id))
        if cur.rowcount == 0:
          return self.send_json(404, {"error": "todo_not_found"})
      return self.send_json(200, {"ok": True})

    return self.send_json(404, {"error": "not_found"})


class DualStackHTTPServer(ThreadingHTTPServer):
  address_family = socket.AF_INET6

  def server_bind(self):
    self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
    super().server_bind()


if __name__ == "__main__":
  initialize_database(DB_PATH)
  FILES_ROOT.mkdir(parents=True, exist_ok=True)
  host = os.environ.get("GARDEN_HEALTH_HOST", "127.0.0.1")
  port = int(os.environ.get("GARDEN_HEALTH_PORT", "8792"))
  if host in ("0.0.0.0", "::"):
    DualStackHTTPServer(("::", port), Handler).serve_forever()
  else:
    ThreadingHTTPServer((host, port), Handler).serve_forever()
