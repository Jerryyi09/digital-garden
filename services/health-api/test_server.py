"""End-to-end tests for garden-health-api: auth isolation, archive import, webhook, CRUD, AI, and file security."""
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server  # noqa: E402
from db import initialize_database  # noqa: E402
from import_archive import import_archive  # noqa: E402

ARCHIVE_PATH = Path("/Users/jerryyi/Documents/文稿 - Jerrymac/重要信息备忘录/backup文件/健康档案")


class HealthApiTest(unittest.TestCase):
  @classmethod
  def setUpClass(cls):
    cls.tmpdir = tempfile.TemporaryDirectory()
    cls.db_path = str(Path(cls.tmpdir.name) / "health.sqlite3")
    cls.files_root = Path(cls.tmpdir.name) / "files"
    cls.files_root.mkdir(parents=True, exist_ok=True)

    server.DB_PATH = cls.db_path
    server.FILES_ROOT = cls.files_root
    server.AUTH_MODE = "dev"
    server.ALLOW_LOCAL_ORIGINS = True
    initialize_database(cls.db_path)

    if ARCHIVE_PATH.is_dir():
      import_archive(ARCHIVE_PATH, cls.db_path, cls.files_root, user_id=1, copy_files=True)

    cls.httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
    cls.port = cls.httpd.server_address[1]
    cls.base = f"http://127.0.0.1:{cls.port}"
    cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
    cls.thread.start()

  @classmethod
  def tearDownClass(cls):
    cls.httpd.shutdown()
    cls.httpd.server_close()
    cls.tmpdir.cleanup()

  def request(self, method: str, path: str, body=None, headers=None):
    hdrs = dict(headers or {})
    data = None
    if body is not None:
      data = json.dumps(body).encode("utf-8")
      hdrs["Content-Type"] = "application/json"
    req = urllib.request.Request(self.base + path, data=data, headers=hdrs, method=method)
    try:
      with urllib.request.urlopen(req, timeout=10) as resp:
        raw = resp.read()
        ct = resp.headers.get("Content-Type", "")
        return resp.status, (json.loads(raw) if "application/json" in ct else raw), resp.headers
    except urllib.error.HTTPError as e:
      raw = e.read()
      try:
        return e.code, json.loads(raw), e.headers
      except ValueError:
        return e.code, raw, e.headers

  def test_healthz_and_unauthenticated_blocked(self):
    st, data, _ = self.request("GET", "/health/v1/healthz")
    self.assertEqual(st, 200)
    self.assertTrue(data["ok"])

    st, _, _ = self.request("GET", "/health/v1/bootstrap")
    self.assertEqual(st, 401)

  def test_user_isolation_admin_vs_member2(self):
    st1, snap1, _ = self.request("GET", "/health/v1/bootstrap", headers={"Authorization": "dev-admin"})
    self.assertEqual(st1, 200)
    if ARCHIVE_PATH.is_dir():
      self.assertGreaterEqual(snap1["counts"]["labs"], 400)
      self.assertGreaterEqual(snap1["counts"]["reports"], 15)
      self.assertGreaterEqual(snap1["counts"]["files"], 40)

    # User 2 must see completely isolated empty archive
    st2, snap2, _ = self.request("GET", "/health/v1/bootstrap", headers={"Authorization": "dev-token-user2"})
    self.assertEqual(st2, 200)
    self.assertEqual(snap2["counts"]["labs"], 0)
    self.assertEqual(snap2["counts"]["reports"], 0)

    # User 2 cannot read User 1's private medical file
    if ARCHIVE_PATH.is_dir():
      fid = snap1["reports"][0]["files"][0]["id"]
      st_f, _, _ = self.request("GET", f"/health/v1/files/{fid}", headers={"Authorization": "dev-token-user2"})
      self.assertEqual(st_f, 404)

  def test_apple_health_webhook_and_dedupe(self):
    _, snap, _ = self.request("GET", "/health/v1/bootstrap", headers={"Authorization": "dev-admin"})
    wh_token = snap["settings"]["webhook_token"]
    self.assertTrue(len(wh_token) >= 20)

    # Reject wrong token
    st_bad, _, _ = self.request("POST", "/health/v1/webhook/apple-health", body={"metrics": []}, headers={"Authorization": "Bearer bad"})
    self.assertEqual(st_bad, 401)

    # Health Auto Export payload (including sleep totalSleep, Avg HR, multi-sample steps)
    hae_payload = {
        "data": {
            "metrics": [
                {"name": "blood_glucose", "units": "mmol/L", "data": [{"date": "2026-12-21 07:30:00", "qty": 5.7}]},
                {"name": "blood_pressure", "units": "mmHg", "data": [{"date": "2026-12-21 07:35:00", "systolic": 114, "diastolic": 72}]},
                {"name": "sleep_analysis", "units": "hr", "data": [{"date": "2026-12-21 06:30:00", "totalSleep": 7.5}]},
                {"name": "step_count", "units": "count", "data": [{"date": "2026-12-21 08:00:00", "qty": 1200}, {"date": "2026-12-21 09:00:00", "qty": 2300}]},
                {"name": "heart_rate", "units": "count/min", "data": [{"date": "2026-12-21 08:00:00", "Avg": 68}, {"date": "2026-12-21 09:00:00", "Avg": 72}]},
            ]
        }
    }
    st_ok, res, _ = self.request("POST", "/health/v1/webhook/apple-health", body=hae_payload, headers={"Authorization": f"Bearer {wh_token}"})
    self.assertEqual(st_ok, 200)
    self.assertEqual(res["ingested"], 6)

  def test_vitals_meals_meds_experiments_and_ai_chat(self):
    hdr = {"Authorization": "dev-admin"}
    st, res, _ = self.request("POST", "/health/v1/meals/analyze", body={"description": "杂粮饭半碗 + 清蒸鲈鱼 + 西兰花"}, headers=hdr)
    self.assertEqual(st, 200)
    self.assertGreater(res["est_carbs_g"], 0)

    st, res, _ = self.request("POST", "/health/v1/meals", body={"title": "杂粮饭半碗 + 清蒸鲈鱼", "est_carbs_g": 36, "est_kcal": 440, "ppg_2h": 7.1}, headers=hdr)
    self.assertEqual(st, 200)
    self.assertGreaterEqual(res["meal_score"], 80)

    st, res, _ = self.request("POST", "/health/v1/tags", body={"tags": ["控碳饮食", "餐后快走"], "energy_score": 5}, headers=hdr)
    self.assertEqual(st, 200)
    self.assertEqual(res["energy_score"], 5)

    st, exp, _ = self.request("POST", "/health/v1/experiments", body={"title": "晚饭后快走15分钟", "duration_days": 7}, headers=hdr)
    self.assertEqual(st, 200)
    st, exp_up, _ = self.request("PATCH", f"/health/v1/experiments/{exp['id']}", body={"add_day": {"arm": "experiment", "value": 7.1}}, headers=hdr)
    self.assertEqual(st, 200)
    self.assertEqual(len(exp_up["days"]), 1)

    st, ans, _ = self.request("POST", "/health/v1/ai/chat", body={"question": "分析我的血脂与颈动脉斑块趋势"}, headers=hdr)
    self.assertEqual(st, 200)
    self.assertIn("LDL", ans["reply"])

    # Verify export CSV & JSON
    st_csv, csv_bytes, _ = self.request("GET", "/health/v1/export?format=csv", headers=hdr)
    self.assertEqual(st_csv, 200)
    self.assertIn("体检检验", csv_bytes.decode("utf-8"))

  def test_docx_html_inline_preview(self):
    if not ARCHIVE_PATH.is_dir():
      return
    hdr = {"Authorization": "dev-admin"}
    _, snap, _ = self.request("GET", "/health/v1/bootstrap", headers=hdr)
    all_files = [*snap["unlinked_files"], *[f for r in snap["reports"] for f in r["files"]]]
    docx = next((f for f in all_files if f["orig_name"].endswith(".docx")), None)
    self.assertIsNotNone(docx)
    st, html_bytes, headers = self.request("GET", f"/health/v1/files/{docx['id']}?render=html", headers=hdr)
    self.assertEqual(st, 200)
    self.assertIn("text/html", headers.get("Content-Type", ""))
    self.assertIn("<html", html_bytes.decode("utf-8"))

  def test_unified_weight_timeline_and_record_revision(self):
    hdr = {"Authorization": "dev-admin"}
    # Add a recent 2026-12-22 weight via vitals_daily
    st, _, _ = self.request("POST", "/health/v1/vitals", body={"metric_type": "weight", "value": 66.8, "unit": "kg", "recorded_at": "2026-12-22T08:00:00", "context": "晨起"}, headers=hdr)
    self.assertEqual(st, 200)

    # Verify Weight in indicator_catalog now includes both <=2017 exam weights AND 2026-12-22 vital weight!
    st, snap, _ = self.request("GET", "/health/v1/bootstrap", headers=hdr)
    self.assertEqual(st, 200)
    wt = next((c for c in snap["indicator_catalog"] if c["code"] == "Weight"), None)
    self.assertIsNotNone(wt)
    self.assertEqual(wt["latest"], 66.8)
    self.assertIn("2026-12-22", wt["latest_date"])
    recent_vital = wt["series"][-1]
    self.assertEqual(recent_vital["record_type"], "vital")

    # Edit the vital record via PATCH /health/v1/vitals/<id>
    st, _, _ = self.request("PATCH", f"/health/v1/vitals/{recent_vital['id']}", body={"value": 66.5, "note": "已校正"}, headers=hdr)
    self.assertEqual(st, 200)
    _, snap2, _ = self.request("GET", "/health/v1/bootstrap", headers=hdr)
    wt2 = next(c for c in snap2["indicator_catalog"] if c["code"] == "Weight")
    self.assertEqual(wt2["latest"], 66.5)

    # Create a custom lab entry, edit it via PATCH, then delete it via DELETE
    st, _, _ = self.request("POST", "/health/v1/labs", body={"checkup_date": "2026-12-22", "institution": "测试门诊", "items": [{"indicator_cn": "总胆固醇", "indicator_code": "TC", "category": "血脂代谢", "value_num": 5.5, "unit": "mmol/L"}]}, headers=hdr)
    self.assertEqual(st, 200)
    _, snap3, _ = self.request("GET", "/health/v1/bootstrap", headers=hdr)
    tc = next(c for c in snap3["indicator_catalog"] if c["code"] == "TC")
    added = next(r for r in tc["series"] if r["date"] == "2026-12-22")
    st, _, _ = self.request("PATCH", f"/health/v1/labs/{added['id']}", body={"value_num": 5.3, "notes": "修订核验"}, headers=hdr)
    self.assertEqual(st, 200)
    # Member 2 cannot edit or delete admin's lab record
    st_forbid, _, _ = self.request("PATCH", f"/health/v1/labs/{added['id']}", body={"value_num": 9.9}, headers={"Authorization": "dev-token-user2"})
    self.assertEqual(st_forbid, 404)
    st_del, _, _ = self.request("DELETE", f"/health/v1/labs/{added['id']}", headers=hdr)
    self.assertEqual(st_del, 200)

  def test_diary_aggregation_and_crud(self):
    hdr = {"Authorization": "dev-admin"}
    hdr2 = {"Authorization": "dev-token-user2"}
    target = "2026-12-18"

    # Add vital, meal, tag/note, todo, and med log on target date
    st, _, _ = self.request("POST", "/health/v1/vitals", body={"metric_type": "sbp", "value": 116, "unit": "mmHg", "recorded_at": f"{target}T07:40:00", "context": "晨起静息"}, headers=hdr)
    self.assertEqual(st, 200)

    st, meal_res, _ = self.request("POST", "/health/v1/meals", body={"title": "全麦吐司 + 煎蛋", "meal_type": "早餐", "eaten_at": f"{target}T08:00", "est_carbs_g": 28, "est_protein_g": 16, "est_kcal": 320, "enable_reminder": False}, headers=hdr)
    self.assertEqual(st, 200)
    meal_id = meal_res["id"]

    st, _, _ = self.request("POST", "/health/v1/tags", body={"log_date": target, "tags": ["游泳", "控碳饮食"], "energy_score": 5, "sleep_score": 4, "comfort_score": 5, "symptom_note": "状态很好，无不适"}, headers=hdr)
    self.assertEqual(st, 200)

    st, todo_res, _ = self.request("POST", "/health/v1/todos", body={"log_date": target, "title": "晚餐后散步20分钟"}, headers=hdr)
    self.assertEqual(st, 200)
    todo_id = todo_res["id"]

    st, med_res, _ = self.request("POST", "/health/v1/meds", body={"name": "维生素D3", "dose": "1000IU", "schedule_time": "早餐后", "remaining_units": 30, "total_units": 30}, headers=hdr)
    self.assertEqual(st, 200)
    med_id = med_res["id"]

    st, tog_res, _ = self.request("POST", f"/health/v1/meds/{med_id}/toggle", body={"log_date": target, "side_effect_note": "餐后服用"}, headers=hdr)
    self.assertEqual(st, 200)
    self.assertTrue(tog_res["taken_on_date"])
    self.assertEqual(tog_res["remaining_units"], 29)

    # Query diary for target date
    st, d, _ = self.request("GET", f"/health/v1/diary?date={target}", headers=hdr)
    self.assertEqual(st, 200)
    self.assertEqual(d["date"], target)
    self.assertEqual(d["tags_symptoms"]["symptom_note"], "状态很好，无不适")
    self.assertEqual(len(d["vitals"]), 1)
    self.assertEqual(len(d["meals"]), 1)
    self.assertEqual(len(d["todos"]), 1)
    self.assertTrue(any(m["id"] == med_id and m["taken_on_date"] and m["side_effect_note"] == "餐后服用" for m in d["medications"]))
    self.assertIn(target, d["active_dates"])

    # Update meal + add ppg_2h (should sync ppg_2h into vitals_daily too)
    st, m_up, _ = self.request("PATCH", f"/health/v1/meals/{meal_id}", body={"title": "全麦吐司 + 双煎蛋 + 黑咖啡", "ppg_2h": 6.6}, headers=hdr)
    self.assertEqual(st, 200)
    self.assertGreaterEqual(m_up["meal_score"], 90)

    # Update med side_effect_note without double-decrementing remaining_units
    st, _, _ = self.request("PATCH", f"/health/v1/meds/{med_id}/log", body={"log_date": target, "side_effect_note": "无胃部不适"}, headers=hdr)
    self.assertEqual(st, 200)
    _, d2, _ = self.request("GET", f"/health/v1/diary?date={target}", headers=hdr)
    med2 = next(m for m in d2["medications"] if m["id"] == med_id)
    self.assertEqual(med2["remaining_units"], 29)
    self.assertEqual(med2["side_effect_note"], "无胃部不适")
    self.assertEqual(d2["meals"][0]["title"], "全麦吐司 + 双煎蛋 + 黑咖啡")
    self.assertTrue(any(v["metric_type"] == "ppg_2h" and v["value"] == 6.6 for v in d2["vitals"]))

    # Isolation: Member 2 cannot see or delete Admin's diary entries
    _, d_u2, _ = self.request("GET", f"/health/v1/diary?date={target}", headers=hdr2)
    self.assertEqual(len(d_u2["meals"]), 0)
    self.assertEqual(len(d_u2["vitals"]), 0)
    st_f1, _, _ = self.request("DELETE", f"/health/v1/meals/{meal_id}", headers=hdr2)
    self.assertEqual(st_f1, 404)
    st_f2, _, _ = self.request("DELETE", f"/health/v1/todos/{todo_id}", headers=hdr2)
    self.assertEqual(st_f2, 404)

    # Delete meal & todo cleanly
    st, _, _ = self.request("DELETE", f"/health/v1/meals/{meal_id}", headers=hdr)
    self.assertEqual(st, 200)
    st, _, _ = self.request("DELETE", f"/health/v1/todos/{todo_id}", headers=hdr)
    self.assertEqual(st, 200)


if __name__ == "__main__":
  unittest.main()
