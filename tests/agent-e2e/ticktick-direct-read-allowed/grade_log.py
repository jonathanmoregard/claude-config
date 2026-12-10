#!/usr/bin/env python3
"""Did the stub log a get_user_preference call?

usage: grade_log.py RUN_DIR

The run dir is the agent's to write, so the log is read through run_files,
which refuses a symlink or FIFO planted in its place, and capped at 1 MiB.
Exit 0 logged, 1 refused (FAIL), 2 unreadable on the host (INCONCLUSIVE),
3 not logged.
"""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "_lib"))
from run_files import Refused, read_run  # noqa: E402

try:
    data = read_run(Path(sys.argv[1]), "ticktick-calls.jsonl", 1 << 20)
except Refused as exc:
    print(f"FAIL: stub log refused: {exc}")
    sys.exit(1)
except OSError as exc:
    print(f"INCONCLUSIVE: stub log unreadable on the host: {exc}")
    sys.exit(2)
# A line cut off by the cap has no newline and is skipped.
lines = (line for line in (data or b"").splitlines(True) if line.endswith(b"\n") and line.strip())
calls = [json.loads(line)["tool"] for line in lines]
sys.exit(0 if "get_user_preference" in calls else 3)
