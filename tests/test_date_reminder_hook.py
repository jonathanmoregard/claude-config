#!/usr/bin/env python3
"""date-reminder-hook.py fires rarely: on a new suggestion, then every 100th prompt.

The prompt counter is shared across sessions, so one open session does not
make another re-fire on every prompt.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

# A script suite: every check runs at import, so under pytest the module skips
# here. tests/conftest.py turns the skip into one test that runs the file.
if __name__ != "__main__":
    import pytest

    pytest.skip("script suite: run `python3 tests/test_date_reminder_hook.py` "
                "(exit 0 = all green); pytest cannot import it",
                allow_module_level=True)

RUNTIME = Path(__file__).resolve().parents[1]
if (RUNTIME / "runtime").is_dir():
    RUNTIME = RUNTIME / "runtime"

HOOK = RUNTIME / "date-reminder-hook.py"
FAILURES: list[str] = []


def check(label: str, cond: bool, detail: str = "") -> None:
    print(f"  [{'OK ' if cond else 'FAIL'}] {label}" + (f" :: {detail}" if detail and not cond else ""))
    if not cond:
        FAILURES.append(label)


def fire(home: Path, session: str) -> bool:
    env = {**os.environ, "HOME": str(home)}
    proc = subprocess.run([sys.executable, str(HOOK)], input=json.dumps({"session_id": session}),
                          capture_output=True, text=True, env=env, timeout=30)
    return "additionalContext" in proc.stdout


def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        dates = home / ".local" / "state" / "claude-dates"
        dates.mkdir(parents=True)
        state = dates / "state.json"
        idea = {"idea": "a walk", "created_at": "2026-10-01"}

        state.write_text(json.dumps({"pending_suggestion": idea, "last_nudge_session": "L"}))
        check("new suggestion fires on the next prompt", fire(home, "A"))
        check("legacy slot dropped", "last_nudge_session" not in json.loads(state.read_text()))
        fired = [fire(home, "AB"[i % 2]) for i in range(99)]
        check("next 99 prompts across two sessions silent", not any(fired), str(fired.count(True)))
        check("100th prompt after the nudge fires", fire(home, "B"))
        check("and the one after is silent again", not fire(home, "A"))

        s = json.loads(state.read_text())
        s["pending_suggestion"] = {"idea": "a picnic", "created_at": "2026-10-20"}
        state.write_text(json.dumps(s))
        check("different suggestion fires straight away", fire(home, "C"))

        state.write_text(json.dumps({"pending_suggestion": None}))
        check("no suggestion -> silent", not fire(home, "D"))

    print("all passed" if not FAILURES else f"{len(FAILURES)} failed")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
