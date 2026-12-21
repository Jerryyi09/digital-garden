"""Create a consistent online backup of the WAL-mode Health SQLite database."""
import sqlite3
import sys
from pathlib import Path


def backup(source: str, target: str):
  src_path = Path(source)
  dst_path = Path(target)
  if not src_path.is_file():
    raise FileNotFoundError(f"source database missing: {source}")
  if dst_path.exists():
    raise FileExistsError(f"refusing to overwrite existing backup: {target}")
  dst_path.parent.mkdir(parents=True, exist_ok=True)
  src = sqlite3.connect(str(src_path), timeout=15)
  dst = sqlite3.connect(str(dst_path))
  try:
    src.backup(dst)
  finally:
    dst.close()
    src.close()


if __name__ == "__main__":
  if len(sys.argv) != 3:
    raise SystemExit("usage: backup.py SOURCE_SQLITE TARGET_SQLITE")
  backup(sys.argv[1], sys.argv[2])
  print(f"Backed up to {sys.argv[2]}")
