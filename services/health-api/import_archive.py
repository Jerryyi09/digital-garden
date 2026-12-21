"""Idempotent importer for 1997-2026 health Excel workbook, DOCX advice, Apple Health CSV, and original files.

Uses Python standard library ONLY so it runs inside the NUC container and on macOS with zero dependencies.
"""
import argparse
import csv
import mimetypes
import re
import shutil
import sqlite3
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

from db import connect, ensure_user_initialized, initialize_database, map_system_group, now_ms

NS_XLSX = {"a": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


def _col_idx(ref: str) -> int:
  col = "".join(ch for ch in ref if ch.isalpha())
  n = 0
  for ch in col:
    n = n * 26 + (ord(ch.upper()) - 64)
  return n - 1


def read_xlsx_sheets(xlsx_path: Path) -> dict[str, list[list[str]]]:
  sheets: dict[str, list[list[str]]] = {}
  with zipfile.ZipFile(xlsx_path) as z:
    ss = []
    if "xl/sharedStrings.xml" in z.namelist():
      root = ET.fromstring(z.read("xl/sharedStrings.xml"))
      for si in root.findall("a:si", NS_XLSX):
        ss.append("".join(t.text or "" for t in si.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t")))
    wb = ET.fromstring(z.read("xl/workbook.xml"))
    rels = ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))
    rid_to_target = {r.attrib["Id"]: r.attrib["Target"] for r in rels}
    for sh in wb.findall(".//a:sheet", NS_XLSX):
      name = sh.attrib["name"]
      rid = sh.attrib["{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"]
      target = "xl/" + rid_to_target[rid].lstrip("/")
      sroot = ET.fromstring(z.read(target))
      rows = []
      for row in sroot.findall(".//a:sheetData/a:row", NS_XLSX):
        cells = {}
        for c in row.findall("a:c", NS_XLSX):
          idx = _col_idx(c.attrib["r"])
          t = c.attrib.get("t")
          v = c.find("a:v", NS_XLSX)
          if v is None:
            is_el = c.find("a:is", NS_XLSX)
            val = (
                "".join(x.text or "" for x in is_el.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t"))
                if is_el is not None
                else ""
            )
          elif t == "s":
            val = ss[int(v.text)]
          else:
            val = v.text or ""
          cells[idx] = val.strip()
        if cells:
          mx = max(cells.keys()) + 1
          rows.append([cells.get(i, "") for i in range(mx)])
      sheets[name] = rows
  return sheets


def read_docx_text(docx_path: Path) -> str:
  with zipfile.ZipFile(docx_path) as z:
    root = ET.fromstring(z.read("word/document.xml"))
  paras = []
  for p in root.iter("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}p"):
    txt = "".join(t.text or "" for t in p.iter("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}t")).strip()
    if txt:
      paras.append(txt)
  return "\n\n".join(paras)


def parse_float(val: str):
  if val is None:
    return None
  s = str(val).strip()
  if not s:
    return None
  try:
    return float(s)
  except ValueError:
    return None


def parse_ref_bounds(ref: str):
  s = (ref or "").strip()
  if not s:
    return None, None
  m = re.match(r"^([0-9.]+)\s*[-–~]\s*([0-9.]+)$", s)
  if m:
    return float(m.group(1)), float(m.group(2))
  m = re.match(r"^[<≤]\s*([0-9.]+)$", s)
  if m:
    return None, float(m.group(1))
  m = re.match(r"^[>≥]\s*([0-9.]+)$", s)
  if m:
    return float(m.group(1)), None
  return None, None


def extract_year(text: str) -> int:
  m = re.search(r"(19\d{2}|20\d{2})", str(text or ""))
  return int(m.group(1)) if m else 0


def map_hk_metric(hk_type: str, metric_cn: str) -> str:
  mapping = {
      "HKQuantityTypeIdentifierBloodGlucose": "fpg",
      "HKQuantityTypeIdentifierBloodPressureSystolic": "sbp",
      "HKQuantityTypeIdentifierBloodPressureDiastolic": "dbp",
      "HKQuantityTypeIdentifierBodyMass": "weight",
      "HKQuantityTypeIdentifierBodyMassIndex": "bmi",
      "HKQuantityTypeIdentifierHeight": "height",
      "HKQuantityTypeIdentifierRestingHeartRate": "rhr",
      "HKQuantityTypeIdentifierHeartRate": "pulse",
      "HKQuantityTypeIdentifierStepCount": "steps",
      "HKQuantityTypeIdentifierHeartRateVariabilitySDNN": "hrv",
      "HKQuantityTypeIdentifierBodyFatPercentage": "body_fat",
      "HKQuantityTypeIdentifierWaistCircumference": "waist",
  }
  if hk_type in mapping:
    return mapping[hk_type]
  if "血糖" in metric_cn:
    return "fpg"
  if "收缩" in metric_cn:
    return "sbp"
  if "舒张" in metric_cn:
    return "dbp"
  if "体重" in metric_cn:
    return "weight"
  return "other"


def import_archive(archive_dir: Path, db_path: str, files_root: Path, user_id: int = 1, copy_files: bool = True) -> dict:
  initialize_database(db_path)
  stats = {
      "labs": 0,
      "echo": 0,
      "imaging": 0,
      "reports": 0,
      "files": 0,
      "vitals": 0,
      "rechecks": 0,
      "meds": 0,
  }
  ts = now_ms()

  xlsx_files = sorted(archive_dir.glob("*.xlsx"))
  if not xlsx_files:
    raise FileNotFoundError(f"No .xlsx workbook found in {archive_dir}")
  sheets = read_xlsx_sheets(xlsx_files[0])

  docx_path = archive_dir / "诊断建议.docx"
  advice_md = read_docx_text(docx_path) if docx_path.is_file() else ""

  with connect(db_path) as db:
    ensure_user_initialized(db, user_id, "")

    # 1. Profile from 总览与趋势
    overview = sheets.get("总览与趋势", [])
    display_name = "个人健康档案"
    gender, birth_date, family_history, his_id, baseline_summary = "", "", "", "", ""
    if overview:
      title_cell = overview[0][0] if overview[0] else ""
      if "—" in title_cell:
        display_name = title_cell.split("—", 1)[0].strip()
      if len(overview) > 1 and overview[1]:
        meta_line = overview[1][0]
        baseline_summary = meta_line
        g_m = re.search(r"性别：([^|]+)", meta_line)
        b_m = re.search(r"出生：([0-9-]+)", meta_line)
        f_m = re.search(r"家族史：([^|]+)", meta_line)
        h_m = re.search(r"HISID：([0-9A-Za-z]+)", meta_line)
        gender = g_m.group(1).strip() if g_m else ""
        birth_date = b_m.group(1).strip() if b_m else ""
        family_history = f_m.group(1).strip() if f_m else ""
        his_id = h_m.group(1).strip() if h_m else ""
    db.execute(
        """UPDATE user_profile SET display_name=?, gender=?, birth_date=?, family_history=?,
           his_id=?, baseline_summary=?, clinical_advice_md=?, updated_at=? WHERE user_id=?""",
        (display_name, gender, birth_date, family_history, his_id, baseline_summary, advice_md, ts, user_id),
    )

    # 2. Clear previous source='import' rows for idempotency while preserving user-added manual records
    db.execute("DELETE FROM lab_results WHERE user_id=? AND source='import'", (user_id,))
    db.execute("DELETE FROM echo_comparisons WHERE user_id=?", (user_id,))
    db.execute("DELETE FROM imaging_records WHERE user_id=?", (user_id,))
    db.execute("DELETE FROM report_archive WHERE user_id=?", (user_id,))

    # 3. Import 报告来源与说明 -> report_archive
    report_rows = sheets.get("报告来源与说明", [])
    year_to_report_id: dict[int, int] = {}
    in_manifest = False
    for row in report_rows:
      if not row or not any(row):
        continue
      first = row[0]
      if first == "检查日期":
        in_manifest = True
        continue
      if first.startswith("二、"):
        in_manifest = False
        continue
      if not in_manifest or len(row) < 5:
        continue
      checkup_date, inst, orig_files, status, summary = (row + ["", "", "", "", ""])[:5]
      if "排除" in status:
        continue
      yr = extract_year(checkup_date)
      cur = db.execute(
          """INSERT INTO report_archive
             (user_id, checkup_date, year, institution, title, summary, status, orig_filenames, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
          (user_id, checkup_date, yr, inst, f"{checkup_date} · {inst}", summary, status, orig_files, ts),
      )
      stats["reports"] += 1
      if yr and yr not in year_to_report_id:
        year_to_report_id[yr] = cur.lastrowid

    # 4. Import 标准化长表_AI分析用 -> lab_results
    tidy_rows = sheets.get("标准化长表_AI分析用", [])
    header_idx = -1
    for i, r in enumerate(tidy_rows):
      if r and r[0] == "Record_ID":
        header_idx = i
        break
    if header_idx >= 0:
      for r in tidy_rows[header_idx + 1:]:
        if len(r) < 8 or not r[6]:
          continue
        r = (r + [""] * 14)[:14]
        rec_id, cdate, yr_s, age_s, inst, cat, cn, code, val_num_s, val_txt, unit, ref_rng, flag, notes = r
        yr = int(parse_float(yr_s) or extract_year(cdate))
        age = int(parse_float(age_s)) if parse_float(age_s) is not None else None
        val_num = parse_float(val_num_s)
        ref_low, ref_high = parse_ref_bounds(ref_rng)
        sys_group = map_system_group(cat)
        rep_id = year_to_report_id.get(yr)
        db.execute(
            """INSERT INTO lab_results
               (user_id, source_record_id, checkup_date, year, age, institution, category, system_group,
                indicator_cn, indicator_code, value_num, value_text, unit, ref_low, ref_high, ref_range,
                abnormal_flag, notes, report_id, source, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', ?)""",
            (
                user_id,
                rec_id,
                cdate,
                yr,
                age,
                inst,
                cat,
                sys_group,
                cn,
                code or cn,
                val_num,
                val_txt,
                unit,
                ref_low,
                ref_high,
                ref_rng,
                flag or "正常",
                notes,
                rep_id,
                ts,
            ),
        )
        stats["labs"] += 1

    # 5. Import 心脑血管影像与功能 -> echo_comparisons + imaging_records
    cv_rows = sheets.get("心脑血管影像与功能", [])
    section = ""
    for r in cv_rows:
      if not r or not any(r):
        continue
      head = r[0]
      if head == "超声心动图参数":
        section = "echo"
        continue
      if head == "检查日期":
        section = "imaging"
        continue
      if head.startswith("一、") or head.startswith("二、"):
        section = ""
        continue
      if section == "echo" and len(r) >= 4:
        r = (r + [""] * 7)[:7]
        param_cn, param_code, unit, v16, v26, delta, notes = r
        if not param_code:
          continue
        db.execute(
            """INSERT OR REPLACE INTO echo_comparisons
               (user_id, param_cn, param_code, unit, val_2016, val_2026, delta, notes)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (user_id, param_cn, param_code, unit, v16, v26, delta, notes),
        )
        stats["echo"] += 1
      elif section == "imaging" and len(r) >= 5:
        r = (r + [""] * 7)[:7]
        edate, inst, item, quant, findings, flag, src_file = r
        if not item:
          continue
        st = "ok"
        if "斑块" in flag or "斑块" in findings:
          st = "alert"
        elif "异常" in flag or "增厚" in findings or "随访" in flag or "偏" in flag:
          st = "warn"
        db.execute(
            """INSERT INTO imaging_records
               (user_id, exam_date, institution, item_name, quantitative_summary, findings,
                status, status_label, source_file, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (user_id, edate, inst, item, quant, findings, st, flag or "正常", src_file, ts),
        )
        stats["imaging"] += 1

    # 6. Import AppleHealth CSV -> vitals_daily
    ah_csv = archive_dir / "apple_health_export" / "AppleHealth可导入数据_1997-2026.csv"
    if ah_csv.is_file():
      with ah_csv.open("r", encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
          val = parse_float(row.get("Value", ""))
          if val is None:
            continue
          d = (row.get("Date") or "").strip()
          t = (row.get("Time") or "08:30:00").strip()
          recorded_at = f"{d}T{t}"
          mtype = map_hk_metric(row.get("HealthKit_Type", ""), row.get("Metric_CN", ""))
          note = (row.get("Note") or "").strip()
          ctx = "空腹" if mtype == "fpg" else "体检基线"
          db.execute(
              """INSERT OR IGNORE INTO vitals_daily
                 (user_id, recorded_at, metric_type, value, unit, context, source, note, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, 'apple_health_import', ?, ?)""",
              (user_id, recorded_at, mtype, val, (row.get("Unit") or "").strip(), ctx, note, ts),
          )
          stats["vitals"] += 1

    # 7. Seed initial recheck checklist & medications if empty
    if db.execute("SELECT COUNT(*) FROM recheck_items WHERE user_id=?", (user_id,)).fetchone()[0] == 0:
      default_rechecks = [
          ("75g OGTT + 空腹胰岛素/C肽（明确糖耐量分型）", "糖代谢", 90, "优先补齐基线", "评估餐后 2h 血糖与胰岛素抵抗"),
          ("血脂全套 + LDL-C + non-HDL-C + ApoB", "血脂心血管", 90, "3 个月复查 / 用药后 4–6 周", "监测 LDL-C 是否达标 <2.60 mmol/L"),
          ("连续 7 天早晚家庭血压监测", "血压", 30, "近期优先", "补齐 2017 年后静息血压基线"),
          ("肝功全套（GGT/ALT/AST）+ 肌酸激酶 CK + 腹部超声", "肝胆功能", 120, "3–6 个月随访", "明确有无脂肪肝复发并监测用药安全"),
          ("血清叶酸 + 维生素 B12 + 同型半胱氨酸 (HCY)", "心脑血管", 180, "下次抽血加查", "当前 HCY 13.01 μmol/L，理想值 <10"),
          ("双侧颈动脉彩超（对照右颈分叉 5.3×1.5mm 斑块）", "血管影像", 365, "6–12 个月复查", "追踪斑块大小与回声稳定性"),
          ("腰椎与髋部 DXA 骨密度 + 25-羟维生素 D", "骨代谢", 365, "年度复评", "2017 年超声骨密度 T=-1.56 需跟进"),
      ]
      for title, cat, days, due_label, note in default_rechecks:
        db.execute(
            """INSERT INTO recheck_items (user_id, title, category, interval_days, due_label, notes)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (user_id, title, cat, days, due_label, note),
        )
        stats["rechecks"] += 1

    if db.execute("SELECT COUNT(*) FROM medications WHERE user_id=?", (user_id,)).fetchone()[0] == 0:
      default_meds = [
          ("维生素 D3 + 钙剂（骨量维护）", "1 粒 · 随餐", "每日早餐后", 24, 30, 7, "针对 2017 骨量减少基础养护"),
          ("降脂处方方案（待心内科复诊确认）", "遵医嘱启用", "每晚睡前", 30, 30, 7, "门诊重点讨论匹伐他汀 / 瑞舒伐他汀"),
      ]
      for name, dose, sched, rem, tot, warn, note in default_meds:
        db.execute(
            """INSERT INTO medications (user_id, name, dose, schedule_time, remaining_units, total_units, warn_days, notes, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (user_id, name, dose, sched, rem, tot, warn, note, ts),
        )
        stats["meds"] += 1

    # 8. Index and optionally copy original report files
    user_files_dir = files_root / str(user_id)
    if copy_files:
      user_files_dir.mkdir(parents=True, exist_ok=True)

    # Collect all reports from 体检报告/, 门诊检查/, plus 诊断建议.docx & workbook
    candidates: list[tuple[Path, str, str]] = []
    for sub, cat in (("体检报告", "体检报告"), ("门诊检查", "门诊检查")):
      base = archive_dir / sub
      if base.is_dir():
        for p in sorted(base.rglob("*")):
          if p.is_file() and not p.name.startswith("."):
            rel = p.relative_to(archive_dir).as_posix()
            candidates.append((p, rel, cat))
    if docx_path.is_file():
      candidates.append((docx_path, docx_path.name, "诊疗建议"))

    for src, rel, cat in candidates:
      dest = user_files_dir / rel
      if copy_files:
        dest.parent.mkdir(parents=True, exist_ok=True)
        if not dest.exists() or dest.stat().st_size != src.stat().st_size:
          shutil.copy2(src, dest)
      mime, _ = mimetypes.guess_type(src.name)
      if not mime:
        ext = src.suffix.lower()
        mime = {
            ".mht": "message/rfc822",
            ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            ".pdf": "application/pdf",
            ".jpeg": "image/jpeg",
            ".jpg": "image/jpeg",
            ".html": "text/html",
        }.get(ext, "application/octet-stream")
      yr = extract_year(rel)
      rep_id = year_to_report_id.get(yr)
      db.execute(
          """INSERT INTO report_files (user_id, report_id, rel_path, orig_name, mime_type, size_bytes, category, year, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(user_id, rel_path) DO UPDATE SET
               report_id=excluded.report_id, mime_type=excluded.mime_type, size_bytes=excluded.size_bytes, year=excluded.year""",
          (user_id, rep_id, rel, src.name, mime, src.stat().st_size, cat, yr, ts),
      )
      stats["files"] += 1

  return stats


def main():
  parser = argparse.ArgumentParser(description="Import 1997-2026 health archive into garden-health SQLite DB")
  parser.add_argument("--archive", required=True, help="Path to 健康档案 directory")
  parser.add_argument("--db", required=True, help="Path to health.sqlite3")
  parser.add_argument("--files-dir", required=True, help="Target root directory for private original files")
  parser.add_argument("--user-id", type=int, default=1, help="Target AList user_id (default: 1 = admin)")
  parser.add_argument("--no-copy-files", action="store_true", help="Index metadata without copying original files")
  args = parser.parse_args()
  result = import_archive(
      Path(args.archive),
      args.db,
      Path(args.files_dir),
      user_id=args.user_id,
      copy_files=not args.no_copy_files,
  )
  print("Import completed:", result)


if __name__ == "__main__":
  main()
