"""State cache shared by the cron refresh and `app status`.

Every writer recomputes the whole snapshot, so the last complete write is
always the right content.
"""
import json
import os
import time
from pathlib import Path

STATE = Path(os.environ.get("APP_STATE", Path.home() / ".cache/app/state.json"))
LOCK = STATE.with_name(STATE.name + ".lock")


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def _acquire_lock() -> None:
    for _ in range(50):
        try:
            fd = os.open(LOCK, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            try:
                owner = int(LOCK.read_text() or 0)
            except (ValueError, OSError):
                owner = 0
            if not _pid_alive(owner):  # stale: cron's timeout killed the writer mid-write
                LOCK.unlink(missing_ok=True)
                continue
            time.sleep(0.1)  # another writer holds it
            continue
        os.write(fd, str(os.getpid()).encode())
        os.close(fd)
        return
    raise TimeoutError(f"could not acquire {LOCK}")


def save_state(data: dict) -> None:
    STATE.parent.mkdir(parents=True, exist_ok=True)
    _acquire_lock()
    try:
        with open(STATE, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2)
    finally:
        LOCK.unlink(missing_ok=True)


def load_state() -> dict:
    for attempt in range(5):
        try:
            return json.loads(STATE.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            if attempt == 4:
                raise
            time.sleep(0.2)  # a writer may be mid-write: re-read
    raise AssertionError("unreachable")
