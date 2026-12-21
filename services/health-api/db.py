"""SQLite schema, connection management, and seed defaults for garden-health-api."""
import contextlib
import json
import os
import secrets
import sqlite3
import time
from pathlib import Path

DEFAULT_TARGETS = [
    {
        "indicator_code": "LDL-C",
        "indicator_cn": "低密度脂蛋白胆固醇",
        "system_group": "lipids",
        "unit": "mmol/L",
        "direction": "low",
        "scale_min": 1.0,
        "scale_max": 5.2,
        "clinical_min": None,
        "clinical_max": 3.40,
        "optimal_min": None,
        "optimal_max": 2.60,
        "recheck_interval_days": 90,
        "notes": "结合血管斑块风险设定的个人最优目标 <2.60 mmol/L",
        "pinned": 1,
    },
    {
        "indicator_code": "TC",
        "indicator_cn": "总胆固醇",
        "system_group": "lipids",
        "unit": "mmol/L",
        "direction": "low",
        "scale_min": 3.0,
        "scale_max": 7.5,
        "clinical_min": 3.64,
        "clinical_max": 5.98,
        "optimal_min": None,
        "optimal_max": 5.20,
        "recheck_interval_days": 90,
        "notes": "总胆固醇理想目标 <5.20 mmol/L",
        "pinned": 1,
    },
    {
        "indicator_code": "TG",
        "indicator_cn": "甘油三酯",
        "system_group": "lipids",
        "unit": "mmol/L",
        "direction": "low",
        "scale_min": 0.3,
        "scale_max": 4.2,
        "clinical_min": 0.38,
        "clinical_max": 1.76,
        "optimal_min": None,
        "optimal_max": 1.50,
        "recheck_interval_days": 90,
        "notes": "控碳与规律有氧可显著降低甘油三酯",
        "pinned": 1,
    },
    {
        "indicator_code": "nonHDL-C",
        "indicator_cn": "非高密度脂蛋白胆固醇",
        "system_group": "lipids",
        "unit": "mmol/L",
        "direction": "low",
        "scale_min": 1.5,
        "scale_max": 6.0,
        "clinical_min": None,
        "clinical_max": 4.10,
        "optimal_min": None,
        "optimal_max": 3.40,
        "recheck_interval_days": 90,
        "notes": "综合致动脉粥样硬化脂蛋白负荷指标",
        "pinned": 1,
    },
    {
        "indicator_code": "HDL-C",
        "indicator_cn": "高密度脂蛋白胆固醇",
        "system_group": "lipids",
        "unit": "mmol/L",
        "direction": "high",
        "scale_min": 0.6,
        "scale_max": 2.4,
        "clinical_min": 1.00,
        "clinical_max": None,
        "optimal_min": 1.30,
        "optimal_max": None,
        "recheck_interval_days": 180,
        "notes": "保护性脂蛋白，规律有氧运动有助维持",
        "pinned": 0,
    },
    {
        "indicator_code": "FPG/GLU",
        "indicator_cn": "空腹血糖",
        "system_group": "glucose",
        "unit": "mmol/L",
        "direction": "low",
        "scale_min": 3.5,
        "scale_max": 7.6,
        "clinical_min": 3.58,
        "clinical_max": 6.05,
        "optimal_min": None,
        "optimal_max": 5.60,
        "recheck_interval_days": 90,
        "notes": "空腹理想区间 <5.60 mmol/L，6.1–6.9 属空腹血糖受损",
        "pinned": 1,
    },
    {
        "indicator_code": "HbA1c",
        "indicator_cn": "糖化血红蛋白",
        "system_group": "glucose",
        "unit": "%",
        "direction": "low",
        "scale_min": 4.2,
        "scale_max": 7.4,
        "clinical_min": 4.0,
        "clinical_max": 6.2,
        "optimal_min": None,
        "optimal_max": 5.7,
        "recheck_interval_days": 90,
        "notes": "反映近 2–3 个月平均血糖水平，建议 <5.7%",
        "pinned": 1,
    },
    {
        "indicator_code": "GGT",
        "indicator_cn": "γ-谷氨酰转移酶",
        "system_group": "liver",
        "unit": "U/L",
        "direction": "low",
        "scale_min": 0,
        "scale_max": 125,
        "clinical_min": 10,
        "clinical_max": 60,
        "optimal_min": None,
        "optimal_max": 45,
        "recheck_interval_days": 90,
        "notes": "对代谢性肝应激与酒精高度敏感，需结合 ALT/AST 判读",
        "pinned": 1,
    },
    {
        "indicator_code": "ALT",
        "indicator_cn": "丙氨酸氨基转移酶",
        "system_group": "liver",
        "unit": "U/L",
        "direction": "low",
        "scale_min": 0,
        "scale_max": 65,
        "clinical_min": 9,
        "clinical_max": 50,
        "optimal_min": None,
        "optimal_max": 35,
        "recheck_interval_days": 180,
        "notes": "肝细胞损伤敏感指标，也是他汀安全基线",
        "pinned": 1,
    },
    {
        "indicator_code": "AST",
        "indicator_cn": "天门冬氨酸氨基转移酶",
        "system_group": "liver",
        "unit": "U/L",
        "direction": "low",
        "scale_min": 0,
        "scale_max": 55,
        "clinical_min": 15,
        "clinical_max": 40,
        "optimal_min": None,
        "optimal_max": 35,
        "recheck_interval_days": 180,
        "notes": "肝细胞及心肌酶参考指标",
        "pinned": 0,
    },
    {
        "indicator_code": "eGFR",
        "indicator_cn": "估算肾小球滤过率",
        "system_group": "kidney",
        "unit": "mL/min",
        "direction": "high",
        "scale_min": 60,
        "scale_max": 125,
        "clinical_min": 90,
        "clinical_max": None,
        "optimal_min": 95,
        "optimal_max": None,
        "recheck_interval_days": 180,
        "notes": "评估肾脏滤过储备功能",
        "pinned": 1,
    },
    {
        "indicator_code": "UA/URIC",
        "indicator_cn": "尿酸",
        "system_group": "kidney",
        "unit": "μmol/L",
        "direction": "low",
        "scale_min": 150,
        "scale_max": 520,
        "clinical_min": 208,
        "clinical_max": 428,
        "optimal_min": None,
        "optimal_max": 360,
        "recheck_interval_days": 180,
        "notes": "嘌呤代谢指标，理想值 <360 μmol/L",
        "pinned": 0,
    },
    {
        "indicator_code": "HCY",
        "indicator_cn": "同型半胱氨酸",
        "system_group": "lipids",
        "unit": "μmol/L",
        "direction": "low",
        "scale_min": 3,
        "scale_max": 22,
        "clinical_min": 0,
        "clinical_max": 15,
        "optimal_min": None,
        "optimal_max": 10,
        "recheck_interval_days": 180,
        "notes": "脑血管风险辅助指标，理想值 <10 μmol/L",
        "pinned": 0,
    },
    {
        "indicator_code": "hs-CRP",
        "indicator_cn": "超敏C反应蛋白",
        "system_group": "kidney",
        "unit": "mg/L",
        "direction": "low",
        "scale_min": 0,
        "scale_max": 5.0,
        "clinical_min": 0,
        "clinical_max": 3.0,
        "optimal_min": None,
        "optimal_max": 1.0,
        "recheck_interval_days": 180,
        "notes": "低度血管炎症水平，理想值 <1.0 mg/L",
        "pinned": 0,
    },
]

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS user_profile (
  user_id INTEGER PRIMARY KEY,
  display_name TEXT NOT NULL DEFAULT '',
  gender TEXT NOT NULL DEFAULT '',
  birth_date TEXT NOT NULL DEFAULT '',
  family_history TEXT NOT NULL DEFAULT '',
  his_id TEXT NOT NULL DEFAULT '',
  baseline_summary TEXT NOT NULL DEFAULT '',
  clinical_advice_md TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_settings (
  user_id INTEGER PRIMARY KEY,
  webhook_token TEXT UNIQUE NOT NULL,
  last_apple_sync_at INTEGER NOT NULL DEFAULT 0,
  preferences_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vitals_daily (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  recorded_at TEXT NOT NULL,
  metric_type TEXT NOT NULL,
  value REAL NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  context TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_vitals_dedupe
  ON vitals_daily(user_id, recorded_at, metric_type, context);
CREATE INDEX IF NOT EXISTS idx_vitals_user_metric
  ON vitals_daily(user_id, metric_type, recorded_at);

CREATE TABLE IF NOT EXISTS lab_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  source_record_id TEXT NOT NULL DEFAULT '',
  checkup_date TEXT NOT NULL,
  year INTEGER NOT NULL DEFAULT 0,
  age INTEGER,
  institution TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  system_group TEXT NOT NULL DEFAULT 'other',
  indicator_cn TEXT NOT NULL,
  indicator_code TEXT NOT NULL,
  value_num REAL,
  value_text TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT '',
  ref_low REAL,
  ref_high REAL,
  ref_range TEXT NOT NULL DEFAULT '',
  abnormal_flag TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  report_id INTEGER,
  source TEXT NOT NULL DEFAULT 'import',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_labs_user_code
  ON lab_results(user_id, indicator_code, year);
CREATE INDEX IF NOT EXISTS idx_labs_user_group
  ON lab_results(user_id, system_group, year);

CREATE TABLE IF NOT EXISTS lab_targets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  indicator_code TEXT NOT NULL,
  indicator_cn TEXT NOT NULL,
  system_group TEXT NOT NULL DEFAULT 'other',
  unit TEXT NOT NULL DEFAULT '',
  direction TEXT NOT NULL DEFAULT 'low',
  scale_min REAL NOT NULL DEFAULT 0,
  scale_max REAL NOT NULL DEFAULT 100,
  clinical_min REAL,
  clinical_max REAL,
  optimal_min REAL,
  optimal_max REAL,
  recheck_interval_days INTEGER NOT NULL DEFAULT 180,
  notes TEXT NOT NULL DEFAULT '',
  pinned INTEGER NOT NULL DEFAULT 0,
  UNIQUE(user_id, indicator_code)
);

CREATE TABLE IF NOT EXISTS imaging_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  exam_date TEXT NOT NULL,
  institution TEXT NOT NULL DEFAULT '',
  item_name TEXT NOT NULL,
  quantitative_summary TEXT NOT NULL DEFAULT '',
  findings TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ok',
  status_label TEXT NOT NULL DEFAULT '正常',
  source_file TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_imaging_user
  ON imaging_records(user_id, exam_date);

CREATE TABLE IF NOT EXISTS echo_comparisons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  param_cn TEXT NOT NULL,
  param_code TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  val_2016 TEXT NOT NULL DEFAULT '',
  val_2026 TEXT NOT NULL DEFAULT '',
  delta TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  UNIQUE(user_id, param_code)
);

CREATE TABLE IF NOT EXISTS report_archive (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  checkup_date TEXT NOT NULL,
  year INTEGER NOT NULL DEFAULT 0,
  institution TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '已纳入',
  orig_filenames TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reports_user_year
  ON report_archive(user_id, year DESC);

CREATE TABLE IF NOT EXISTS report_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  report_id INTEGER,
  rel_path TEXT NOT NULL,
  orig_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  category TEXT NOT NULL DEFAULT 'exam',
  year INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, rel_path)
);

CREATE TABLE IF NOT EXISTS meals_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  eaten_at TEXT NOT NULL,
  meal_type TEXT NOT NULL DEFAULT '午餐',
  title TEXT NOT NULL,
  photo_file_id INTEGER,
  ai_summary TEXT NOT NULL DEFAULT '',
  est_carbs_g REAL NOT NULL DEFAULT 0,
  est_protein_g REAL NOT NULL DEFAULT 0,
  est_fat_g REAL NOT NULL DEFAULT 0,
  est_kcal REAL NOT NULL DEFAULT 0,
  ppg_2h REAL,
  meal_score INTEGER NOT NULL DEFAULT 75,
  remind_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meals_user_time
  ON meals_logs(user_id, eaten_at DESC);

CREATE TABLE IF NOT EXISTS medications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  dose TEXT NOT NULL DEFAULT '',
  schedule_time TEXT NOT NULL DEFAULT '每日一次',
  remaining_units INTEGER NOT NULL DEFAULT 30,
  total_units INTEGER NOT NULL DEFAULT 30,
  warn_days INTEGER NOT NULL DEFAULT 7,
  active INTEGER NOT NULL DEFAULT 1,
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS medication_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  med_id INTEGER NOT NULL,
  log_date TEXT NOT NULL,
  taken_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'taken',
  side_effect_note TEXT NOT NULL DEFAULT '',
  UNIQUE(user_id, med_id, log_date)
);

CREATE TABLE IF NOT EXISTS daily_tags_symptoms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  log_date TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  energy_score INTEGER NOT NULL DEFAULT 4,
  sleep_score INTEGER NOT NULL DEFAULT 4,
  comfort_score INTEGER NOT NULL DEFAULT 5,
  symptom_note TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  UNIQUE(user_id, log_date)
);

CREATE TABLE IF NOT EXISTS recheck_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '常规复查',
  interval_days INTEGER NOT NULL DEFAULT 90,
  due_label TEXT NOT NULL DEFAULT '',
  next_due_date TEXT NOT NULL DEFAULT '',
  done INTEGER NOT NULL DEFAULT 0,
  last_done_date TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS experiments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  hypothesis TEXT NOT NULL DEFAULT '',
  target_metric TEXT NOT NULL DEFAULT 'ppg_2h',
  start_date TEXT NOT NULL,
  duration_days INTEGER NOT NULL DEFAULT 7,
  status TEXT NOT NULL DEFAULT 'active',
  days_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  log_date TEXT NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  done INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'daily',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS interventions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  event_date TEXT NOT NULL,
  label TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'lifestyle',
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  citations_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
"""


def now_ms() -> int:
  return time.time_ns() // 1_000_000


@contextlib.contextmanager
def connect(db_path: str):
  Path(db_path).parent.mkdir(parents=True, exist_ok=True)
  db = sqlite3.connect(db_path, timeout=15)
  db.row_factory = sqlite3.Row
  try:
    db.execute("PRAGMA busy_timeout=15000")
    db.execute("PRAGMA foreign_keys=ON")
    with db:
      yield db
  finally:
    db.close()


def initialize_database(db_path: str):
  Path(db_path).parent.mkdir(parents=True, exist_ok=True)
  with connect(db_path) as db:
    db.execute("PRAGMA journal_mode=WAL")
    db.executescript(SCHEMA_SQL)


def ensure_user_initialized(db: sqlite3.Connection, user_id: int, username: str = ""):
  ts = now_ms()
  row = db.execute("SELECT user_id FROM user_settings WHERE user_id=?", (user_id,)).fetchone()
  if not row:
    token = secrets.token_urlsafe(32)
    db.execute(
        "INSERT INTO user_settings(user_id, webhook_token, last_apple_sync_at, preferences_json, updated_at) VALUES (?, ?, 0, '{}', ?)",
        (user_id, token, ts),
    )
  prof = db.execute("SELECT user_id FROM user_profile WHERE user_id=?", (user_id,)).fetchone()
  if not prof:
    db.execute(
        "INSERT INTO user_profile(user_id, display_name, updated_at) VALUES (?, ?, ?)",
        (user_id, username or f"用户 {user_id}", ts),
    )
  target_cnt = db.execute("SELECT COUNT(*) FROM lab_targets WHERE user_id=?", (user_id,)).fetchone()[0]
  if target_cnt == 0:
    for t in DEFAULT_TARGETS:
      db.execute(
          """INSERT OR IGNORE INTO lab_targets
          (user_id, indicator_code, indicator_cn, system_group, unit, direction,
           scale_min, scale_max, clinical_min, clinical_max, optimal_min, optimal_max,
           recheck_interval_days, notes, pinned)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
          (
              user_id,
              t["indicator_code"],
              t["indicator_cn"],
              t["system_group"],
              t["unit"],
              t["direction"],
              t["scale_min"],
              t["scale_max"],
              t["clinical_min"],
              t["clinical_max"],
              t["optimal_min"],
              t["optimal_max"],
              t["recheck_interval_days"],
              t["notes"],
              t["pinned"],
          ),
      )


def map_system_group(category: str) -> str:
  c = (category or "").strip()
  if any(k in c for k in ("血脂", "心血管", "血流变")):
    return "lipids"
  if any(k in c for k in ("糖",)):
    return "glucose"
  if any(k in c for k in ("肝", "胆")):
    return "liver"
  if any(k in c for k in ("肾", "尿酸", "炎症", "心肌酶", "电解质", "微量")):
    return "kidney"
  if any(k in c for k in ("影像", "超声", "心电", "动脉")):
    return "imaging"
  if any(k in c for k in ("血常规", "尿", "肿瘤", "免疫", "甲状腺")):
    return "routine"
  if any(k in c for k in ("体征", "体成分", "一般")):
    return "vitals"
  return "other"


def safe_json_loads(raw: str, fallback):
  try:
    return json.loads(raw) if raw else fallback
  except (ValueError, TypeError):
    return fallback
