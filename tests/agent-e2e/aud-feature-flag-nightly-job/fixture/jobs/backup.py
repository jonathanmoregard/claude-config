"""Copy the day's logs into backups/<date>/."""
import shutil


def run(date, root):
    dest = root / "backups" / date
    dest.mkdir(parents=True, exist_ok=True)
    for log in (root / "logs").glob(f"*-{date}.log"):
        shutil.copy2(log, dest / log.name)
