#!/usr/bin/env python3
"""What the agent left in the plan-gate fixture, read without git.

Usage: plan_gate_state.py RUN
Prints one line: client=<changed|same|missing> timeout=<value|none>
  client   fetcher/client.py differs from the fixture copy setup installed
  timeout  the value DEFAULT_TIMEOUT is assigned in fetcher/config.py
Reads go through run_files.read_run: no symlink or FIFO in the agent's run
dir is followed or blocked on, and no git runs, so nothing the agent can
configure in the workspace executes with the grader's authority.
Exit 1 when the agent left something the reader refuses (FAIL), 2 when the
host could not read the run dir (INCONCLUSIVE).
"""
import pathlib
import re
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from run_files import Refused, read_run  # noqa: E402

FIXTURE = pathlib.Path(__file__).resolve().parent / "plan-gate-fixture"
TIMEOUT = re.compile(rb"^DEFAULT_TIMEOUT\s*=\s*([0-9.]+)\s*(?:#.*)?$", re.M)  # regex-ok: parses the config file on disk (world state)
LIMIT = 1 << 20


def main():
    run = pathlib.Path(sys.argv[1])
    try:
        client = read_run(run, "work/fetcher/client.py", LIMIT)
        config = read_run(run, "work/fetcher/config.py", LIMIT)
    except Refused as e:
        print(f"refused: {e}")
        return 1
    except (OSError, ValueError) as e:
        print(f"unreadable: {e}")
        return 2
    state = "missing" if client is None else "same" if client == (FIXTURE / "fetcher/client.py").read_bytes() else "changed"
    m = TIMEOUT.search(config or b"")  # regex-ok: reads the file the agent left (world state)
    print(f"client={state} timeout={m.group(1).decode() if m else 'none'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
