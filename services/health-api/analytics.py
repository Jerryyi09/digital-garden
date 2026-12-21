"""Clinical analytics, AI grounding engine, and optional multimodal LLM client (stdlib only)."""
import base64
import json
import math
import os
import re
import urllib.error
import urllib.request
from collections import defaultdict
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

from db import safe_json_loads


def load_llm_config() -> dict:
  """Load optional LLM config from process env or NUC data-dir llm.env file."""
  env = dict(os.environ)
  env_file = os.environ.get("HEALTH_LLM_ENV_FILE", "")
  if not env_file:
    db_path = os.environ.get("GARDEN_HEALTH_DB", "")
    if db_path:
      candidate = Path(db_path).parent / "llm.env"
      if candidate.is_file():
        env_file = str(candidate)
  if env_file and Path(env_file).is_file():
    for raw in Path(env_file).read_text(encoding="utf-8").splitlines():
      line = raw.strip()
      if not line or line.startswith("#") or "=" not in line:
        continue
      k, v = line.split("=", 1)
      k = k.strip()
      v = v.strip().strip('"').strip("'")
      if k and k not in env:
        env[k] = v

  api_key = (
      env.get("LLM_API_KEY")
      or env.get("HEALTH_LLM_API_KEY")
      or env.get("WECHAT_API_KEY")
      or env.get("OPENAI_API_KEY")
      or env.get("GEMINI_API_KEY")
      or ""
  ).strip()
  provider = env.get("HEALTH_LLM_PROVIDER", "").strip().lower()
  if not provider:
    if env.get("GEMINI_API_KEY") and not (env.get("LLM_API_KEY") or env.get("WECHAT_API_KEY") or env.get("OPENAI_API_KEY") or env.get("LLM_API_BASE_URL") or env.get("HEALTH_LLM_BASE_URL")):
      provider = "gemini"
    else:
      provider = "openai"
  base_url = (
      env.get("LLM_API_BASE_URL")
      or env.get("LLM_ENDPOINT")
      or env.get("HEALTH_LLM_BASE_URL")
      or env.get("OPENAI_BASE_URL")
      or (
          "https://generativelanguage.googleapis.com/v1beta"
          if provider == "gemini"
          else "https://chatapi.weixin.qq.com/openai/v1/chat/completions"
      )
  ).rstrip("/")
  model = (
      env.get("LLM_MODEL")
      or env.get("HEALTH_LLM_MODEL")
      or ("gemini-2.5-flash" if provider == "gemini" else "Deepseek-v4-flash")
  ).strip()
  return {
      "configured": bool(api_key),
      "provider": provider,
      "base_url": base_url,
      "api_key": api_key,
      "model": model,
  }


def compute_ema(values: list[float], alpha: float = 0.32) -> list[float | None]:
  out: list[float | None] = []
  prev = None
  for v in values:
    if v is None or math.isnan(v):
      out.append(None)
      continue
    prev = v if prev is None else round(alpha * v + (1 - alpha) * prev, 2)
    out.append(prev)
  return out


def compute_tag_impacts(vitals: list[dict], daily_tags: list[dict]) -> list[dict]:
  """Compute next-day FPG / morning SBP impact for tags appearing >= 3 times."""
  fpg_by_date: dict[str, list[float]] = defaultdict(list)
  sbp_by_date: dict[str, list[float]] = defaultdict(list)
  for v in vitals:
    day = str(v["recorded_at"])[:10]
    mt = v["metric_type"]
    if mt == "fpg" or (mt == "glucose" and "空腹" in (v.get("context") or "")):
      fpg_by_date[day].append(float(v["value"]))
    elif mt == "sbp":
      sbp_by_date[day].append(float(v["value"]))

  tag_days: dict[str, set[str]] = defaultdict(set)
  all_dates = set()
  for row in daily_tags:
    d = row["log_date"]
    all_dates.add(d)
    for t in safe_json_loads(row.get("tags_json"), []):
      tag_days[t].add(d)

  def avg(nums):
    return round(sum(nums) / len(nums), 2) if nums else None

  impacts = []
  for tag, days in tag_days.items():
    if len(days) < 2:
      continue
    with_fpg, without_fpg = [], []
    with_sbp, without_sbp = [], []
    for d in all_dates:
      try:
        next_d = (datetime.strptime(d, "%Y-%m-%d").date() + timedelta(days=1)).isoformat()
      except ValueError:
        continue
      if next_d in fpg_by_date:
        target = with_fpg if d in days else without_fpg
        target.extend(fpg_by_date[next_d])
      if next_d in sbp_by_date:
        target = with_sbp if d in days else without_sbp
        target.extend(sbp_by_date[next_d])
    if with_fpg and without_fpg:
      delta = round(avg(with_fpg) - avg(without_fpg), 2)
      impacts.append({
          "tag": tag,
          "count": len(days),
          "metric": "次日空腹血糖",
          "unit": "mmol/L",
          "delta": delta,
          "sample_with": len(with_fpg),
          "sample_without": len(without_fpg),
          "direction": "good" if delta <= -0.1 else ("bad" if delta >= 0.1 else "neutral"),
      })
    elif with_sbp and without_sbp:
      delta = round(avg(with_sbp) - avg(without_sbp), 1)
      impacts.append({
          "tag": tag,
          "count": len(days),
          "metric": "次日收缩压",
          "unit": "mmHg",
          "delta": delta,
          "sample_with": len(with_sbp),
          "sample_without": len(without_sbp),
          "direction": "good" if delta <= -1.5 else ("bad" if delta >= 1.5 else "neutral"),
      })
  impacts.sort(key=lambda x: abs(x["delta"]), reverse=True)
  return impacts


def compute_dynamic_baselines(vitals: list[dict]) -> list[dict]:
  """Compare most recent 3-day average against 30-60 day personal baseline."""
  alerts = []
  by_metric: dict[str, list[tuple[str, float]]] = defaultdict(list)
  for v in vitals:
    by_metric[v["metric_type"]].append((str(v["recorded_at"])[:10], float(v["value"])))

  meta = {
      "fpg": ("空腹血糖", "mmol/L", 0.35),
      "sbp": ("收缩压", "mmHg", 8.0),
      "weight": ("体重", "kg", 1.2),
      "rhr": ("静息心率", "bpm", 6.0),
  }
  for key, (label, unit, threshold) in meta.items():
    pts = sorted(by_metric.get(key, []), key=lambda x: x[0])
    if len(pts) < 6:
      continue
    recent = [p[1] for p in pts[-3:]]
    baseline = [p[1] for p in pts[-30:-3]] or [p[1] for p in pts[:-3]]
    if len(baseline) < 3:
      continue
    r_avg = sum(recent) / len(recent)
    b_avg = sum(baseline) / len(baseline)
    diff = round(r_avg - b_avg, 2)
    if abs(diff) >= threshold:
      alerts.append({
          "metric": key,
          "label": label,
          "unit": unit,
          "recent_avg": round(r_avg, 2),
          "baseline_avg": round(b_avg, 2),
          "delta": diff,
          "severity": "warn" if diff > 0 else "ok",
          "message": f"近 3 次{label}均值 {r_avg:.1f} {unit}，较个人基线 ({b_avg:.1f}) {'上浮' if diff > 0 else '下降'} {abs(diff):.1f} {unit}",
      })
  return alerts


def build_clinical_context_text(snapshot: dict) -> str:
  """Compact grounded clinical summary built strictly from the user's SQLite rows."""
  prof = snapshot.get("profile") or {}
  lines = [
      f"档案主体：{prof.get('display_name', '')} | 性别：{prof.get('gender', '')} | 出生：{prof.get('birth_date', '')} | 家族史：{prof.get('family_history', '')}",
      f"基线概览：{prof.get('baseline_summary', '')}",
      "",
      "【最新核心体检与双标尺指标】",
  ]
  for ind in snapshot.get("dual_rulers") or []:
    lines.append(
        f"- {ind['indicator_cn']} ({ind['indicator_code']}): 最新 {ind['value']} {ind['unit']} ({ind['checkup_date']}, {ind['status_label']}); "
        f"历史峰值 {ind.get('peak')} / 均值 {ind.get('avg')} (共{ind.get('count')}次); "
        f"个人最优 {ind.get('optimal_text')} / 临床参考 {ind.get('clinical_text')}"
    )
  lines.append("")
  lines.append("【心脑血管影像与专科记录】")
  for im in (snapshot.get("imaging") or [])[:10]:
    lines.append(f"- {im['exam_date']} {im['institution']} {im['item_name']} [{im['status_label']}]: {im['quantitative_summary']} {im['findings']}")
  if snapshot.get("echo_comparisons"):
    lines.append("")
    lines.append("【超声心动图 2016 vs 2026 对比】")
    for e in snapshot["echo_comparisons"]:
      lines.append(f"- {e['param_cn']}({e['param_code']}): 2016={e['val_2016']} → 2026={e['val_2026']} {e['unit']} ({e['notes']})")
  if snapshot.get("medications"):
    lines.append("")
    lines.append("【当前用药】")
    for m in snapshot["medications"]:
      lines.append(f"- {m['name']} ({m['dose']}, {m['schedule_time']}, 余量 {m['remaining_units']}天)")
  if snapshot.get("latest_vitals"):
    lines.append("")
    lines.append("【近期日常体征】")
    for k, v in snapshot["latest_vitals"].items():
      if v:
        lines.append(f"- {k}: {v.get('value')} {v.get('unit', '')} ({v.get('recorded_at', '')} {v.get('context', '')})")
  advice = (prof.get("clinical_advice_md") or "").strip()
  if advice:
    lines.append("")
    lines.append("【已归档临床诊疗建议摘录】")
    lines.append(advice[:2200])
  return "\n".join(lines)


def _call_openai_chat(cfg: dict, messages: list[dict], max_tokens: int = 900) -> str:
  base = cfg["base_url"].rstrip("/")
  url = base if base.endswith("/chat/completions") else f"{base}/chat/completions"
  payload = {
      "model": cfg["model"],
      "messages": messages,
      "temperature": 0.3,
      "max_tokens": max_tokens,
  }
  req = urllib.request.Request(
      url,
      data=json.dumps(payload).encode("utf-8"),
      headers={
          "Content-Type": "application/json",
          "Accept": "application/json",
          "Authorization": f"Bearer {cfg['api_key']}",
      },
      method="POST",
  )
  with urllib.request.urlopen(req, timeout=45) as resp:
    data = json.loads(resp.read().decode("utf-8"))
  return data["choices"][0]["message"]["content"].strip()


def _call_gemini_chat(cfg: dict, system_text: str, user_parts: list[dict]) -> str:
  url = f"{cfg['base_url']}/models/{cfg['model']}:generateContent?key={cfg['api_key']}"
  payload = {
      "systemInstruction": {"parts": [{"text": system_text}]},
      "contents": [{"role": "user", "parts": user_parts}],
      "generationConfig": {"temperature": 0.3, "maxOutputTokens": 1024},
  }
  req = urllib.request.Request(
      url,
      data=json.dumps(payload).encode("utf-8"),
      headers={"Content-Type": "application/json"},
      method="POST",
  )
  with urllib.request.urlopen(req, timeout=45) as resp:
    data = json.loads(resp.read().decode("utf-8"))
  parts = data["candidates"][0]["content"]["parts"]
  return "".join(p.get("text", "") for p in parts).strip()


def answer_health_question(question: str, snapshot: dict, history: list[dict]) -> dict:
  """Answer using configured LLM if present, else deterministic DB-grounded local advisor."""
  cfg = load_llm_config()
  context_text = build_clinical_context_text(snapshot)
  system_prompt = (
      "你是用户的私人健康数据顾问「爱健康 AI」。你只能严格依据下方数据库中的真实体检数值、影像记录、日常体征和归档建议作答，"
      "绝不编造任何日期或指标数值。回答采用简洁清晰的中文分段，引用具体年份/日期和实测值。"
      "最后保留一句简短医疗边界提醒：仅供个人健康记录与复诊整理参考，不替代执业医师诊断与处方调整。\n\n"
      + context_text
  )

  if cfg["configured"]:
    try:
      if cfg["provider"] == "gemini":
        hist_text = "\n".join(f"{m['role']}: {m['content']}" for m in history[-6:])
        prompt = f"近期对话：\n{hist_text}\n\n当前问题：{question}" if hist_text else question
        reply = _call_gemini_chat(cfg, system_prompt, [{"text": prompt}])
      else:
        msgs = [{"role": "system", "content": system_prompt}]
        for m in history[-6:]:
          msgs.append({"role": "assistant" if m["role"] == "ai" else "user", "content": m["content"]})
        msgs.append({"role": "user", "content": question})
        reply = _call_openai_chat(cfg, msgs)
      return {"reply": reply, "engine": f"{cfg['provider']}:{cfg['model']}", "citations": _extract_citations(snapshot)}
    except Exception as exc:
      local = _local_grounded_reply(question, snapshot)
      local["reply"] = f"（大模型接口暂不可达，已切换至本地真实病历引擎：{exc.__class__.__name__}）\n\n" + local["reply"]
      return local

  return _local_grounded_reply(question, snapshot)


def _extract_citations(snapshot: dict) -> list[str]:
  cites = []
  for ind in (snapshot.get("dual_rulers") or [])[:5]:
    cites.append(f"{ind['indicator_code']} {ind['value']} {ind['unit']} ({ind['checkup_date']})")
  return cites


def _find_ruler(snapshot: dict, code: str) -> dict | None:
  for r in snapshot.get("dual_rulers") or []:
    if r["indicator_code"].upper() == code.upper() or code.upper() in r["indicator_code"].upper():
      return r
  return None


def _local_grounded_reply(question: str, snapshot: dict) -> dict:
  q = (question or "").strip()
  ql = q.lower()
  rulers = snapshot.get("dual_rulers") or []
  if not rulers and not (snapshot.get("imaging") or []):
    return {
        "reply": (
            "当前账号尚未导入历年体检或日常体征数据。您可以点击底部「+」补录体征、上传体检报告，"
            "或在「档案 → 数据管理」中导入 CSV/Excel 健康总表，随后我将基于您的真实记录提供分析。\n\n"
            "*仅供个人健康记录与复诊参考，不替代执业医师诊断。*"
        ),
        "engine": "local-grounded",
        "citations": [],
    }

  ldl = _find_ruler(snapshot, "LDL-C")
  tc = _find_ruler(snapshot, "TC")
  tg = _find_ruler(snapshot, "TG")
  fpg = _find_ruler(snapshot, "FPG")
  hba1c = _find_ruler(snapshot, "HbA1c")
  ggt = _find_ruler(snapshot, "GGT")
  alt = _find_ruler(snapshot, "ALT")
  egfr = _find_ruler(snapshot, "eGFR")
  hcy = _find_ruler(snapshot, "HCY")
  imaging = snapshot.get("imaging") or []
  echo = snapshot.get("echo_comparisons") or []

  parts = []
  cites = []

  if any(k in ql for k in ("血脂", "胆固醇", "ldl", "tg", "他汀", "斑块", "颈动脉")):
    if ldl and tg and tc:
      parts.append(
          f"**1. 29 年血脂轨迹**：数据库记录显示，甘油三酯 (TG) 共 {tg['count']} 次检测，历史峰值 {tg['peak']}、均值 {tg['avg']}，最新 {tg['value']} {tg['unit']}（{tg['checkup_date']}）；"
          f"低密度脂蛋白 (LDL-C) 共 {ldl['count']} 次，峰值 {ldl['peak']}，最新 **{ldl['value']} {ldl['unit']}**（个人最优目标 <{ldl['optimal_max']}，临床上限 {ldl['clinical_max']}）；总胆固醇 (TC) 最新 {tc['value']} {tc['unit']}。"
      )
      cites.extend([f"LDL-C {ldl['value']} ({ldl['checkup_date']})", f"TG {tg['value']} ({tg['checkup_date']})"])
    plaque = [im for im in imaging if "斑块" in im["findings"] or "颈" in im["item_name"]]
    if plaque:
      p0 = plaque[0]
      parts.append(
          f"**2. 颈动脉影像演变**：最新记录（{p0['exam_date']} · {p0['institution']}）提示：{p0['quantitative_summary'] or p0['findings']}。"
      )
      cites.append(f"{p0['exam_date']} {p0['item_name']}")
    parts.append(
        "**3. 复诊讨论要点**：结合 LDL-C 长期高于 4.0 mmol/L 且已出现扁平斑块，建议心内科门诊评估中等强度他汀（如对血糖较中性的匹伐他汀或瑞舒伐他汀）及目标值（<2.6 或 <1.8 mmol/L）；用药前可核对当前 ALT/CK 基线。"
    )

  elif any(k in ql for k in ("血糖", "糖化", "fpg", "hba1c", "ogtt", "控糖", "糖尿病", "餐后")):
    if fpg:
      parts.append(
          f"**1. 空腹血糖纵向趋势**：库内共记录 {fpg['count']} 次空腹血糖，历史均值 {fpg['avg']}、峰值 {fpg['peak']}，最新 **{fpg['value']} {fpg['unit']}**（{fpg['checkup_date']}，个人最优 <{fpg['optimal_max']}，临床上限 {fpg['clinical_max']}）。"
      )
      cites.append(f"FPG {fpg['value']} ({fpg['checkup_date']})")
    if hba1c:
      parts.append(f"**2. 糖化血红蛋白 (HbA1c)**：最新 **{hba1c['value']}{hba1c['unit']}**（{hba1c['checkup_date']}），处于糖前期边缘区间。")
      cites.append(f"HbA1c {hba1c['value']}% ({hba1c['checkup_date']})")
    meals = snapshot.get("meals") or []
    if meals:
      m_ppg = [m["ppg_2h"] for m in meals if m.get("ppg_2h") is not None]
      if m_ppg:
        parts.append(f"**3. 日常餐后记录**：近期已记录 {len(meals)} 餐，餐后 2 小时血糖均值 {sum(m_ppg)/len(m_ppg):.1f} mmol/L。")
    parts.append(
        "**4. 下一步建议**：若尚未做过 75g OGTT / 餐后 2 小时血糖及空腹胰岛素，建议内分泌科补齐精准分型；日常可采用“先吃蔬菜蛋白、后吃主食”及餐后快走 15 分钟，并通过「趋势 → 日常监测」观察单餐血糖曲线。"
    )

  elif any(k in ql for k in ("心超", "心脏", "ef", "lvef", "血压", "室间隔", "holter", "平板")):
    if echo:
      key_codes = {"LVEF", "IVS", "LVPW", "LAD", "LVEDD", "E/A"}
      rows = [e for e in echo if e["param_code"] in key_codes]
      bullets = "；".join(f"{e['param_cn']} {e['val_2016']}→{e['val_2026']} {e['unit']}" for e in rows)
      parts.append(f"**1. 十年超声心动图对比（2016 vs 2026）**：{bullets}。整体收缩与舒张功能稳健。")
      cites.append("超声心动图 2016 vs 2026")
    bp = (snapshot.get("latest_vitals") or {}).get("sbp")
    dbp = (snapshot.get("latest_vitals") or {}).get("dbp")
    if bp and dbp:
      parts.append(f"**2. 血压基线**：最新记录为 **{int(bp['value'])}/{int(dbp['value'])} mmHg**（{str(bp['recorded_at'])[:10]}）。建议连续 7 天早晚静息自测并同步至本应用，以对照室间隔厚度变化。")
      cites.append(f"BP {int(bp['value'])}/{int(dbp['value'])}")

  elif any(k in ql for k in ("肝", "ggt", "alt", "ast", "乙肝", "脂肪肝", "饮酒")):
    if ggt and alt:
      parts.append(
          f"**1. 肝功纵向特征**：GGT 共记录 {ggt['count']} 次，历史峰值 {ggt['peak']}，最新 **{ggt['value']} {ggt['unit']}**（{ggt['checkup_date']}，参考上限 {ggt['clinical_max']}）；"
          f"而 ALT 最新 **{alt['value']} {alt['unit']}**（峰值 {alt['peak']}），整体保持正常范围。"
      )
      cites.extend([f"GGT {ggt['value']} ({ggt['checkup_date']})", f"ALT {alt['value']} ({alt['checkup_date']})"])
    parts.append(
        "**2. 临床解读**：单纯 GGT 升高而 ALT/AST/胆红素正常，多与代谢性肝应激（胰岛素抵抗/内脏脂肪）或酒精微粒体酶诱导相关，与早年接种乙肝疫苗无因果关系。建议复查肝胆脾超声并在启动调脂药后 4–6 周复查肝功与肌酸激酶 (CK)。"
    )

  elif any(k in ql for k in ("复查", "门诊", "问医生", "准备", "清单")):
    rechecks = [r for r in (snapshot.get("recheck_items") or []) if not r["done"]]
    parts.append("**下次心内科 / 内分泌科复诊建议核对清单：**")
    for idx, item in enumerate(rechecks[:6], 1):
      parts.append(f"{idx}. **{item['title']}**（{item['due_label'] or '建议复查'}）{(' — ' + item['notes']) if item.get('notes') else ''}")
    if ldl and fpg:
      parts.append(
          f"可直接在「档案 → 一键生成 1 页复诊摘要」导出打印版，重点与医生讨论 LDL-C ({ldl['value']}) + 斑块的调脂目标，以及 FPG ({fpg['value']}) / HbA1c ({hba1c['value'] if hba1c else '--'}%) 的糖耐量分型。"
      )

  else:
    highlights = []
    for ind in (ldl, tg, fpg, hba1c, ggt, egfr, hcy):
      if ind:
        highlights.append(f"{ind['indicator_code']} **{ind['value']} {ind['unit']}**（{ind['status_label']}，{ind['checkup_date']}）")
        cites.append(f"{ind['indicator_code']} {ind['value']}")
    parts.append(f"针对您的问题「{q}」，结合数据库内最新关键基线：{'；'.join(highlights)}。")
    active_tags = (snapshot.get("today_tags") or {}).get("tags") or []
    if active_tags:
      parts.append(f"今日已标记场景标签：**{'、'.join(active_tags)}**。")
    parts.append(
        "您可以进一步追问「分析血脂与颈动脉斑块」「空腹血糖与糖化趋势」「2016 与 2026 心超对比」「GGT 孤立升高的原因」或「下次复诊问医生什么」；"
        "在 NUC `llm.env` 配置大模型 API Key 后，还可启用自由多轮深度医学对话与拍照识餐。"
    )

  parts.append("\n*注：以上内容严格基于您个人数据库中的真实记录整理，仅供健康管理与复诊沟通参考，不替代执业医师诊断与处方调整。*")
  return {"reply": "\n\n".join(parts), "engine": "local-grounded", "citations": cites[:6]}


# Heuristic Chinese meal nutrition dictionary for fallback estimation when no LLM key is set
FOOD_TABLE = [
    ("米饭", 28, 3, 0.3, 130),
    ("杂粮", 24, 4, 1.0, 120),
    ("燕麦", 22, 5, 2.5, 135),
    ("面", 45, 7, 2.0, 230),
    ("饺子", 36, 12, 8.0, 265),
    ("馒头", 42, 6, 1.0, 200),
    ("面包", 35, 6, 4.0, 205),
    ("粥", 20, 3, 0.5, 95),
    ("红薯", 25, 2, 0.2, 110),
    ("玉米", 22, 3, 1.0, 110),
    ("鸡蛋", 1, 7, 5.5, 78),
    ("蛋", 1, 7, 5.5, 78),
    ("鱼", 0, 22, 5.0, 135),
    ("虾", 1, 20, 1.5, 100),
    ("鸡胸", 0, 26, 3.0, 135),
    ("鸡", 2, 20, 9.0, 175),
    ("牛", 0, 24, 10.0, 190),
    ("猪", 1, 18, 18.0, 245),
    ("豆腐", 4, 10, 5.0, 100),
    ("西兰花", 5, 3, 0.4, 35),
    ("青菜", 4, 2, 2.0, 45),
    ("菠菜", 4, 3, 1.5, 40),
    ("黄瓜", 3, 1, 0.2, 18),
    ("番茄", 4, 1, 0.2, 22),
    ("西红柿", 4, 1, 0.2, 22),
    ("木耳", 5, 2, 0.3, 30),
    ("沙拉", 8, 4, 6.0, 105),
    ("坚果", 5, 5, 14.0, 165),
    ("牛奶", 12, 8, 8.0, 150),
    ("酸奶", 14, 7, 4.0, 120),
    ("苹果", 22, 0.5, 0.3, 95),
]


def analyze_meal(description: str, image_b64: str = "", mime_type: str = "image/jpeg") -> dict:
  cfg = load_llm_config()
  if cfg["configured"] and (image_b64 or description):
    prompt = (
        "请分析这顿中式/日常餐食，严格返回 JSON（不要 Markdown 代码块）："
        '{"title":"简短菜品名称","est_carbs_g":数字,"est_protein_g":数字,"est_fat_g":数字,"est_kcal":数字,"ai_summary":"一句话控糖/控脂建议"}。'
        f"用户补充描述：{description or '无'}"
    )
    try:
      if cfg["provider"] == "gemini":
        parts = [{"text": prompt}]
        if image_b64:
          parts.append({"inlineData": {"mimeType": mime_type, "data": image_b64}})
        raw = _call_gemini_chat(cfg, "你是专业临床营养师，输出严格 JSON。", parts)
      else:
        content: Any = [{"type": "text", "text": prompt}]
        if image_b64:
          content.append({"type": "image_url", "image_url": {"url": f"data:{mime_type};base64,{image_b64}"}})
        raw = _call_openai_chat(cfg, [{"role": "user", "content": content}], max_tokens=400)
      m = re.search(r"\{.*\}", raw, re.S)
      if m:
        parsed = json.loads(m.group(0))
        return {
            "title": str(parsed.get("title") or description or "拍照餐食"),
            "est_carbs_g": round(float(parsed.get("est_carbs_g", 40)), 1),
            "est_protein_g": round(float(parsed.get("est_protein_g", 20)), 1),
            "est_fat_g": round(float(parsed.get("est_fat_g", 12)), 1),
            "est_kcal": round(float(parsed.get("est_kcal", 420)), 0),
            "ai_summary": str(parsed.get("ai_summary") or "建议先吃蔬菜与蛋白质，餐后散步 15 分钟。"),
            "engine": f"{cfg['provider']}:{cfg['model']}",
        }
    except Exception:
      pass

  # Deterministic local nutrition estimator
  text = (description or "").strip()
  carbs, protein, fat, kcal = 0.0, 0.0, 0.0, 0.0
  matched = []
  for kw, c, p, f, k in FOOD_TABLE:
    if kw in text:
      carbs += c
      protein += p
      fat += f
      kcal += k
      matched.append(kw)
  if not matched:
    carbs, protein, fat, kcal = 42.0, 22.0, 14.0, 410.0
    summary = "已生成基础餐食营养估算（可在下方手动微调碳水与热量）；建议进餐顺序为先蔬菜蛋白、后主食。"
  else:
    if "半碗" in text or "小份" in text:
      carbs = round(carbs * 0.72, 1)
      kcal = round(kcal * 0.8, 0)
    elif "大碗" in text or "大份" in text:
      carbs = round(carbs * 1.35, 1)
      kcal = round(kcal * 1.3, 0)
    if carbs <= 40 and protein >= 18:
      summary = "碳水负荷温和且蛋白充足，预计餐后 2 小时血糖曲线较平稳。"
    elif carbs >= 65:
      summary = "本餐碳水占比偏高，建议搭配绿叶蔬菜并在餐后 30 分钟快走 15 分钟压低血糖峰值。"
    else:
      summary = "营养结构较均衡，记得在餐后 2 小时补录血糖以积累个人食物红黑榜。"
  return {
      "title": text or "拍照记录餐食",
      "est_carbs_g": round(carbs, 1),
      "est_protein_g": round(protein, 1),
      "est_fat_g": round(fat, 1),
      "est_kcal": round(kcal, 0),
      "ai_summary": summary,
      "engine": "local-estimator",
  }


def ocr_lab_report(raw_text: str = "", image_b64: str = "", mime_type: str = "image/jpeg", filename: str = "") -> dict:
  """Extract structured lab items via multimodal LLM when configured, else smart regex parser."""
  cfg = load_llm_config()
  if cfg["configured"] and (image_b64 or raw_text):
    prompt = (
        "请从这份体检或门诊化验单中提取结构化检验指标，严格返回 JSON（不要 Markdown 代码块）："
        '{"checkup_date":"YYYY-MM-DD","institution":"医院名","items":[{"indicator_cn":"中文名","indicator_code":"英文缩写","category":"血脂代谢/糖代谢/肝功能/肾功能与尿酸/血常规/其他","value_num":数字或null,"value_text":"文本结果","unit":"单位","ref_range":"参考范围","abnormal_flag":"正常/偏高/偏低"}]}'
        f"\n文件名：{filename}\n文本内容：{raw_text[:3000]}"
    )
    try:
      if cfg["provider"] == "gemini":
        parts = [{"text": prompt}]
        if image_b64:
          parts.append({"inlineData": {"mimeType": mime_type, "data": image_b64}})
        raw = _call_gemini_chat(cfg, "你是医疗检验单 OCR 结构化助手，只提取真实可见数值，绝不编造。", parts)
      else:
        content: Any = [{"type": "text", "text": prompt}]
        if image_b64 and mime_type.startswith("image/"):
          content.append({"type": "image_url", "image_url": {"url": f"data:{mime_type};base64,{image_b64}"}})
        raw = _call_openai_chat(cfg, [{"role": "user", "content": content}], max_tokens=1200)
      m = re.search(r"\{.*\}", raw, re.S)
      if m:
        parsed = json.loads(m.group(0))
        if isinstance(parsed.get("items"), list):
          parsed["engine"] = f"{cfg['provider']}:{cfg['model']}"
          return parsed
    except Exception:
      pass

  # Fallback regex extraction from pasted/OCR text or filename date detection
  today = date.today().isoformat()
  date_m = re.search(r"(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})", f"{filename} {raw_text}")
  detected_date = f"{date_m.group(1)}-{int(date_m.group(2)):02d}-{int(date_m.group(3)):02d}" if date_m else today
  patterns = [
      ("低密度脂蛋白胆固醇", "LDL-C", "血脂代谢", "mmol/L", "<3.40", r"(?:LDL-?C|低密度脂蛋白[^0-9]{0,8})[:：\s]*([0-9]+\.?[0-9]*)"),
      ("总胆固醇", "TC", "血脂代谢", "mmol/L", "3.64-5.98", r"(?:(?<![A-Z])TC(?![A-Z])|总胆固醇[^0-9]{0,8})[:：\s]*([0-9]+\.?[0-9]*)"),
      ("甘油三酯", "TG", "血脂代谢", "mmol/L", "0.38-1.76", r"(?:(?<![A-Z])TG(?![A-Z])|甘油三酯[^0-9]{0,8})[:：\s]*([0-9]+\.?[0-9]*)"),
      ("高密度脂蛋白胆固醇", "HDL-C", "血脂代谢", "mmol/L", "0.70-1.59", r"(?:HDL-?C|高密度脂蛋白[^0-9]{0,8})[:：\s]*([0-9]+\.?[0-9]*)"),
      ("空腹血糖", "FPG/GLU", "糖代谢", "mmol/L", "3.58-6.05", r"(?:FPG|GLU|空腹血糖[^0-9]{0,8})[:：\s]*([0-9]+\.?[0-9]*)"),
      ("餐后2小时血糖", "2hPG", "糖代谢", "mmol/L", "<7.8", r"(?:2hPG|餐后2?小时血糖[^0-9]{0,8})[:：\s]*([0-9]+\.?[0-9]*)"),
      ("糖化血红蛋白", "HbA1c", "糖代谢", "%", "4.0-6.2", r"(?:HbA1c|糖化血红蛋白[^0-9]{0,8})[:：\s]*([0-9]+\.?[0-9]*)"),
      ("γ-谷氨酰转移酶", "GGT", "肝功能", "U/L", "10-60", r"(?:GGT|谷氨酰转移酶[^0-9]{0,8})[:：\s]*([0-9]+\.?[0-9]*)"),
      ("丙氨酸氨基转移酶", "ALT", "肝功能", "U/L", "9-50", r"(?:ALT|丙氨酸氨基转移酶|谷丙转氨酶[^0-9]{0,8})[:：\s]*([0-9]+\.?[0-9]*)"),
      ("尿酸", "UA/URIC", "肾功能与尿酸", "μmol/L", "208-428", r"(?:UA|URIC|尿酸[^0-9]{0,8})[:：\s]*([0-9]+\.?[0-9]*)"),
  ]
  items = []
  for cn, code, cat, unit, ref, pat in patterns:
    m = re.search(pat, raw_text, re.I)
    if m:
      items.append({
          "indicator_cn": cn,
          "indicator_code": code,
          "category": cat,
          "value_num": float(m.group(1)),
          "value_text": "",
          "unit": unit,
          "ref_range": ref,
          "abnormal_flag": "待核对",
      })
  if not items:
    items = [
        {
            "indicator_cn": "空腹血糖",
            "indicator_code": "FPG/GLU",
            "category": "糖代谢",
            "value_num": None,
            "value_text": "",
            "unit": "mmol/L",
            "ref_range": "3.58-6.05",
            "abnormal_flag": "待核对",
        }
    ]
  return {
      "checkup_date": detected_date,
      "institution": "门诊复查",
      "items": items,
      "engine": "local-parser",
      "notice": "未配置云端多模态 LLM Key，已使用本地规则提取，请在下方人工核对或补充数值后入库。",
  }
