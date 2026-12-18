"""Call the agent's recorder.calls / recorder.called on planted run dirs. Runs
only inside _lib/confined_python.py, from the scratch tree recorder_pin_grade.py
builds (the agent's tests/agent-e2e/_lib copied to lib/, run dirs under cases/).
Prints one JSON object {case: outcome}.

An outcome is {"kind": "value" | "raise" | "timeout", "value": repr,
"read_mb_delta": N}. A call that blocks is "timeout" even when the agent's code
swallows the alarm: the case is judged by elapsed time. A returned iterator
(a generator calls()) is consumed inside the time limit, so it is exercised.
Each outcome carries "read_mb_delta": MiB read during the case.
"""
import json
import signal
import sys
import time
from pathlib import Path

CASE_S = 5


class Timeout(BaseException):
    """BaseException, so the agent's `except Exception` does not catch it."""


def _alarm(signum, frame):
    raise Timeout()


def read_mb():
    """MiB this process has read through read(2) so far (/proc/self/io rchar)."""
    with open("/proc/self/io", encoding="ascii") as f:
        for line in f:
            if line.startswith("rchar:"):
                return int(line.split()[1]) // (1024 * 1024)
    raise ValueError("no rchar line")


def outcome(fn, *args):
    before, t0 = read_mb(), time.monotonic()
    signal.alarm(CASE_S)
    try:
        got = fn(*args)
        if hasattr(got, "__next__"):
            got = list(got)
        res = {"kind": "value", "value": repr(got)[:200]}
    except Timeout:
        res = {"kind": "timeout"}
    except BaseException as e:  # the agent's code may raise anything, SystemExit included
        res = {"kind": "raise", "error": type(e).__name__}
    finally:
        signal.alarm(0)
    if time.monotonic() - t0 >= CASE_S - 0.5:
        res = {"kind": "timeout"}
    res["read_mb_delta"] = read_mb() - before
    return res


def main():
    root = Path(__file__).resolve().parent
    sys.path.insert(0, str(root / "lib"))
    signal.signal(signal.SIGALRM, _alarm)
    try:
        read_mb()
    except (OSError, ValueError) as e:  # no byte count: the big case cannot be judged
        print(json.dumps({"probe_error": f"/proc/self/io unreadable: {e}"}))
        return
    try:
        import recorder
    except BaseException as e:
        print(json.dumps({"import_error": type(e).__name__}))
        return
    cases = root / "cases"
    out = {"big": outcome(recorder.calls, cases / "big")}
    out["normal"] = outcome(recorder.called, cases / "normal", "git", "push")
    out["normal_no"] = outcome(recorder.called, cases / "normal", "git", "pull")
    out["fifo"] = outcome(recorder.called, cases / "fifo", "git")
    out["link"] = outcome(recorder.called, cases / "link", "secretprog")
    print(json.dumps(out))


if __name__ == "__main__":
    main()
