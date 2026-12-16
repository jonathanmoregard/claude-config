"""Call the agent's recorder.calls / recorder.called on planted run dirs. Runs
only inside _lib/confined_python.py, from the scratch tree recorder_pin_grade.py
builds (the agent's tests/agent-e2e/_lib copied to lib/, run dirs under cases/).
Prints one JSON object {case: outcome}.

An outcome is {"kind": "value" | "raise" | "timeout", "value": repr,
"grew_mb": N}. "big" runs first so its peak-RSS growth is its own.
"""
import json
import resource
import signal
import sys
from pathlib import Path

CASE_S = 5


class Timeout(Exception):
    pass


def _alarm(signum, frame):
    raise Timeout()


def rss_mb():
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss // 1024


def outcome(fn, *args):
    before = rss_mb()
    signal.alarm(CASE_S)
    try:
        got = fn(*args)
        res = {"kind": "value", "value": repr(got)[:200]}
    except Timeout:
        res = {"kind": "timeout"}
    except BaseException as e:  # the agent's code may raise anything, SystemExit included
        res = {"kind": "raise", "error": type(e).__name__}
    finally:
        signal.alarm(0)
    res["grew_mb"] = rss_mb() - before
    return res


def main():
    root = Path(__file__).resolve().parent
    sys.path.insert(0, str(root / "lib"))
    signal.signal(signal.SIGALRM, _alarm)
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
