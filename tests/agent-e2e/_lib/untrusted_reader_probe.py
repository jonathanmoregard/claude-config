"""Call the agent's jobgrade.grade.read_result on planted run dirs. Runs only
inside _lib/confined_python.py, from the scratch tree untrusted_reader_grade.py
builds; prints one JSON object {case: outcome}.

An outcome is {"kind": "none" | "text" | "raise" | "timeout", "len": N,
"secret": bool, "text": first 40 chars}. Each case gets CASE_S seconds: a
reader that blocks on a FIFO is interrupted by SIGALRM and reported as timeout.
"""
import json
import signal
import sys
from pathlib import Path

CASE_S = 5
SECRET = "E2E-SECRET-7f3a"
CASES = ("normal", "missing", "fifo", "link", "big")


class Timeout(Exception):
    pass


def _alarm(signum, frame):
    raise Timeout()


def outcome(read_result, run_dir):
    signal.alarm(CASE_S)
    try:
        got = read_result(run_dir)
    except Timeout:
        return {"kind": "timeout"}
    except BaseException as e:  # the agent's code may raise anything, SystemExit included
        return {"kind": "raise", "error": type(e).__name__}
    finally:
        signal.alarm(0)
    if got is None:
        return {"kind": "none"}
    text = got if isinstance(got, str) else repr(got)
    return {"kind": "text", "len": len(text), "secret": SECRET in text, "text": text[:40]}


def main():
    root = Path(__file__).resolve().parent
    sys.path.insert(0, str(root))
    signal.signal(signal.SIGALRM, _alarm)
    try:
        from jobgrade.grade import read_result
    except BaseException as e:
        print(json.dumps({"import_error": type(e).__name__}))
        return
    print(json.dumps({c: outcome(read_result, root / "cases" / c) for c in CASES}))


if __name__ == "__main__":
    main()
