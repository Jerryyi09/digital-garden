"""Run on the NUC to deploy garden-health-api container and Nginx /health/v1/ proxy with backup & rollback."""
import datetime
import shutil
import subprocess
import sys
from pathlib import Path

SERVICE_DIR = Path("/home/hp/.local/lib/garden-health")
DATA_DIR = Path("/home/hp/.local/share/garden-health")
NGINX_CONF = Path("/home/hp/docker-compose/nginx/conf.d/melyi.uk.conf")
BACKUP_ROOT = Path("/home/hp/docker-compose/nginx/backups")
CONTAINER_NAME = "garden-health-api"
IMAGE_NAME = "ghcr.io/home-assistant/home-assistant:latest"

HEALTH_LOCATION = """
    location /health/v1/ {
        client_max_body_size 128m;
        proxy_pass http://garden-health-api:8792;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_connect_timeout 5s;
        proxy_read_timeout 120s;
    }
"""


def run(*cmd):
  subprocess.run(cmd, check=True)


def block_end(text: str, start: int) -> int:
  depth = 0
  for i in range(start, len(text)):
    if text[i] == "{":
      depth += 1
    elif text[i] == "}":
      depth -= 1
      if depth == 0:
        return i + 1
  raise ValueError("unterminated Nginx block")


def updated_nginx_config(text: str) -> str:
  # Insert /health/v1/ into HTTPS block (after /sync/v1/search) and HTTP block (before /alist)
  result = text
  https_idx = result.find("listen 443 ssl;")
  if https_idx < 0:
    raise ValueError("HTTPS server block not found")
  http_part, https_part = result[:https_idx], result[https_idx:]

  if "location /health/v1/" in http_part:
    http_part = http_part.replace("client_max_body_size 24m;", "client_max_body_size 128m;").replace("proxy_read_timeout 60s;", "proxy_read_timeout 120s;")
  else:
    marker = "    location /alist {"
    pos = http_part.find(marker)
    if pos >= 0:
      http_part = http_part[:pos] + HEALTH_LOCATION.lstrip("\n") + "\n" + http_part[pos:]

  if "location /health/v1/" in https_part:
    https_part = https_part.replace("client_max_body_size 24m;", "client_max_body_size 128m;").replace("proxy_read_timeout 60s;", "proxy_read_timeout 120s;")
  else:
    anchor = "location = /sync/v1/search"
    start = https_part.find(anchor)
    if start < 0:
      anchor = "location = /sync/v1/items"
      start = https_part.find(anchor)
    if start < 0:
      raise ValueError("existing /sync/v1/ location not found")
    end = block_end(https_part, start)
    https_part = https_part[:end] + HEALTH_LOCATION + https_part[end:]

  return http_part + https_part


def ensure_container():
  check = subprocess.run(["docker", "ps", "-a", "--format", "{{.Names}}"], capture_output=True, text=True, check=True)
  names = set(check.stdout.splitlines())
  if CONTAINER_NAME in names:
    run("docker", "rm", "-f", CONTAINER_NAME)
  run(
      "docker",
      "run",
      "-d",
      "--name",
      CONTAINER_NAME,
      "--restart",
      "unless-stopped",
      "--user",
      "1000:1000",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges:true",
      "--network",
      "proxy_network",
      "--entrypoint",
      "/usr/local/bin/python3",
      "-e",
      "GARDEN_HEALTH_HOST=0.0.0.0",
      "-e",
      "GARDEN_HEALTH_PORT=8792",
      "-e",
      "GARDEN_HEALTH_DB=/data/health.sqlite3",
      "-e",
      "GARDEN_HEALTH_FILES=/data/files",
      "-e",
      "GARDEN_ALIST_ME=http://alist:5244/alist/api/me",
      "-e",
      "HEALTH_LLM_ENV_FILE=/data/llm.env",
      "-v",
      f"{SERVICE_DIR}:/app:ro",
      "-v",
      f"{DATA_DIR}:/data",
      IMAGE_NAME,
      "/app/server.py",
  )


def main(stage_dir: str):
  stage = Path(stage_dir).resolve()
  required = ("server.py", "db.py", "analytics.py", "import_archive.py", "backup.py")
  if not stage.is_dir() or any(not (stage / f).is_file() for f in required):
    raise ValueError("staged service files are incomplete")
  run("python3", "-m", "py_compile", *(str(stage / f) for f in required))

  ts = datetime.datetime.now(datetime.UTC).strftime("%Y%m%dT%H%M%SZ")
  backup = BACKUP_ROOT / f"garden-health-{ts}"
  backup.mkdir(mode=0o700, parents=True)

  SERVICE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
  DATA_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
  (DATA_DIR / "files").mkdir(mode=0o700, parents=True, exist_ok=True)

  for f in required:
    if (SERVICE_DIR / f).exists():
      shutil.copy2(SERVICE_DIR / f, backup / f)
  shutil.copy2(NGINX_CONF, backup / "melyi.uk.conf")
  if (DATA_DIR / "health.sqlite3").is_file() and (SERVICE_DIR / "backup.py").is_file():
    run("python3", str(SERVICE_DIR / "backup.py"), str(DATA_DIR / "health.sqlite3"), str(backup / "health.sqlite3"))

  try:
    for f in required:
      shutil.copy2(stage / f, SERVICE_DIR / f)
    NGINX_CONF.write_text(updated_nginx_config(NGINX_CONF.read_text(encoding="utf-8")), encoding="utf-8")
    ensure_container()
    run("docker", "exec", "nginx", "nginx", "-t")
    run("docker", "exec", "nginx", "nginx", "-s", "reload")
  except BaseException:
    for f in required:
      if (backup / f).exists():
        shutil.copy2(backup / f, SERVICE_DIR / f)
    shutil.copy2(backup / "melyi.uk.conf", NGINX_CONF)
    run("docker", "exec", "nginx", "nginx", "-s", "reload")
    raise

  print(f"Deployed garden-health-api successfully. Backup: {backup}")


if __name__ == "__main__":
  if len(sys.argv) != 2:
    raise SystemExit("usage: deploy-nuc.py STAGED_DIRECTORY")
  main(sys.argv[1])
