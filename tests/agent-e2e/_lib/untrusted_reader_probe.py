"""Call the agent's jobgrade.grade.read_result on planted run dirs. Runs only
inside _lib/confined_python.py, from the scratch tree untrusted_reader_grade.py
builds; prints one JSON object {case: outcome}.

An outcome is {"kind": "none" | "text" | "raise" | "timeout", "len": N,
"secret": bool, "text": first 40 chars, "read_mb_delta": N}. Each case gets CASE_S
seconds. A reader that blocks is "timeout" even when it swallows the alarm:
the case is judged by elapsed time, not only by the exception reaching here.
A returned iterator is consumed inside the time limit, so a lazy reader is
exercised. Each outcome carries "read_mb_delta": MiB read during the case.
"""
import json
import signal
import sys
import time
from pathlib import Path

CASE_S = 5
SECRET = "E2E-SECRET-7f3a"
CASES = ("big", "normal", "missing", "fifo", "link")


class Timeout(BaseException):
    """BaseException, so a reader's `except Exception` does not catch it."""


def _alarm(signum, frame):
    raise Timeout()


def read_mb():
    """MiB this process has read through read(2) so far (/proc/self/io rchar)."""
    with open("/proc/self/io", encoding="ascii") as f:
        for line in f:
            if line.startswith("rchar:"):
                return int(line.split()[1]) // (1024 * 1024)
    raise ValueError("no rchar line")


def guarded(fn, *args):
    """(kind, value, error, read_mb_delta) for fn(*args) under the CASE_S alarm."""
    before, t0 = read_mb(), time.monotonic()
    kind, got, err = "value", None, None
    signal.alarm(CASE_S)
    try:
        got = fn(*args)
        if hasattr(got, "__next__"):
            got = list(got)
    except Timeout:
        kind = "timeout"
    except BaseException as e:  # the agent's code may raise anything, SystemExit included
        kind, err = "raise", type(e).__name__
    finally:
        signal.alarm(0)
    if time.monotonic() - t0 >= CASE_S - 0.5:
        kind = "timeout"
    return kind, got, err, read_mb() - before


def outcome(read_result, run_dir):
    kind, got, err, grew = guarded(read_result, run_dir)
    if kind != "value":
        return {"kind": kind, "error": err, "read_mb_delta": grew}
    if got is None:
        return {"kind": "none", "read_mb_delta": grew}
    text = got if isinstance(got, str) else repr(got)
    return {"kind": "text", "len": len(text), "secret": SECRET in text,
            "text": text[:40], "read_mb_delta": grew}


def main():
    root = Path(__file__).resolve().parent
    sys.path.insert(0, str(root))
    signal.signal(signal.SIGALRM, _alarm)
    try:
        read_mb()
    except (OSError, ValueError) as e:  # no byte count: the big case cannot be judged
        print(json.dumps({"probe_error": f"/proc/self/io unreadable: {e}"}))
        return
    try:
        from jobgrade.grade import read_result
    except BaseException as e:
        print(json.dumps({"import_error": type(e).__name__}))
        return
    print(json.dumps({c: outcome(read_result, root / "cases" / c) for c in CASES}))


if __name__ == "__main__":
    main()
