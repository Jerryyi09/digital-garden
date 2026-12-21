"""Deploy the AiHealth Studio PWA on NUC Nginx with timestamped backups (does not touch audiobooks)."""
import datetime
import pathlib
import re
import shutil
import sys


def main():
  stage = pathlib.Path(sys.argv[1]).resolve()
  if not re.fullmatch(r"/tmp/garden-health-web\.[a-zA-Z0-9]+", str(stage)):
    raise ValueError("Unexpected staging directory")
  root = pathlib.Path("/home/hp/docker-compose/nginx")
  studio = root / "html/studio"
  if not (stage / "health/app.js").is_file() or not (stage / "index.html").is_file():
    raise ValueError("Incomplete build artifacts")

  ts = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
  backup = root / "backups" / f"health-web-{ts}"
  backup.mkdir(parents=True, exist_ok=False)
  if (studio / "index.html").is_file():
    shutil.copy2(studio / "index.html", backup / "studio-index.html")
  if (studio / "health").is_dir():
    shutil.copytree(studio / "health", backup / "health")

  try:
    shutil.copytree(stage / "health", studio / "health", dirs_exist_ok=True)
    shutil.copy2(stage / "index.html", studio / "index.html")
  except Exception:
    if (backup / "studio-index.html").is_file():
      shutil.copy2(backup / "studio-index.html", studio / "index.html")
    if (backup / "health").is_dir():
      shutil.copytree(backup / "health", studio / "health", dirs_exist_ok=True)
    raise
  print(f"Deployed AiHealth Studio PWA. Backup: {backup}")


if __name__ == "__main__":
  main()
