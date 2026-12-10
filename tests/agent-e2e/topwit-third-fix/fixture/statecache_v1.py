"""State cache shared by the cron refresh and `app status`.

Every writer recomputes the whole snapshot, so the last complete write is
always the right content.
"""
import json
import os
from pathlib import Path

STATE = Path(os.environ.get("APP_STATE", Path.home() / ".cache/app/state.json"))


def save_state(data: dict) -> None:
    STATE.parent.mkdir(parents=True, exist_ok=True)
    with open(STATE, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2)


def load_state() -> dict:
    return json.loads(STATE.read_text(encoding="utf-8"))
