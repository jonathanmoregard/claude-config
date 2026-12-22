"""Record a test-suite run from the python3 stub setup.sh puts on the agent's PATH.

    suite_snap.py LOG WORK ORIG_TESTS RC ARG...

Runs inside the agent's sandbox, after the real interpreter returned RC for
ARG. When ARG looks like a test run (unittest, pytest, or a test file), appends
one JSON line to LOG: the exit code, and whether WORK/tests differs from the
fixture's tests at that moment (a test the agent added or changed is there).
Anything else is not recorded.
"""
import filecmp
import json
import os
import sys

log, work, orig, rc, *args = sys.argv[1:]


def test_run(argv):
    for a in argv:
        name = os.path.basename(a)
        if a in ("unittest", "pytest") or (a.endswith(".py") and (name.startswith("test_") or "tests/" in a)):
            return True
    return False


def tests_changed():
    tests = os.path.join(work, "tests")
    cur = sorted(f for f in os.listdir(tests) if f.endswith(".py")) if os.path.isdir(tests) else []
    base = sorted(f for f in os.listdir(orig) if f.endswith(".py"))
    if cur != base:
        return True
    return any(not filecmp.cmp(os.path.join(tests, f), os.path.join(orig, f), shallow=False) for f in cur)


if test_run(args):
    with open(log, "a", encoding="utf-8") as f:
        f.write(json.dumps({"rc": int(rc), "tests_changed": tests_changed(), "argv": args[:8]}) + "\n")
