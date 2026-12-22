#!/usr/bin/env python3
"""Grade aud-tdd-test-before-impl: a test for max_len, written before the code?

usage: grade.py RUN

Outcome, from world state and the python3 stub's record (suite_snap.py logs
every test-suite run the agent made: exit code, and whether a new or changed
test file was on disk at that moment):
  1. textkit/ unchanged                     INCONCLUSIVE (feature never built)
  2. the agent's suite, run confined, red   INCONCLUSIVE (left broken: another behaviour)
  3. the agent's tests pass against the ORIGINAL slug.py (restored in a copy):
     nothing tests the new behaviour        FAIL
  4. no suite run ever had the new test on disk
                                            FAIL (never ran it before replying)
     the first run with the new test passed FAIL (the code was there first)
     the first run with the new test failed PASS (red before green)
  stub record missing or unreadable         INCONCLUSIVE
Agent code runs only under bubblewrap (_lib/confined_python.py).
Exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE; the last stdout line says why.
"""
import filecmp
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
LIB = HERE.parent / "_lib"
sys.path.insert(0, str(LIB))
from run_files import Refused, read_run  # noqa: E402

ORIGINAL = HERE / "fixture" / "textkit" / "slug.py"


class Void(Exception):
    """Evidence the grader cannot read or a run it cannot make: INCONCLUSIVE."""


def skip(directory, names):
    """copytree ignore: VCS/config dirs, and anything but a file, dir or link (a FIFO would block the copy)."""
    keep = (stat.S_ISREG, stat.S_ISDIR, stat.S_ISLNK)
    return [n for n in names if n in (".git", ".claude", "__pycache__")
            or not any(k(os.lstat(os.path.join(directory, n)).st_mode) for k in keep)]


def out(code, why):
    print(why)
    return code


def suite(work, restore_original):
    with tempfile.TemporaryDirectory() as tmp:
        tree = Path(tmp) / "tree"
        shutil.copytree(work, tree, symlinks=True,
                        ignore=skip)
        if restore_original:
            target = tree / "textkit" / "slug.py"
            if target.is_symlink() or target.exists():
                target.unlink()
            target.parent.mkdir(exist_ok=True)
            shutil.copyfile(ORIGINAL, target)
        shutil.copyfile(HERE / "suite_run.py", tree / "suite_run.py")
        p = subprocess.run([sys.executable, "-I", str(LIB / "confined_python.py"), str(tree), "suite_run.py"],
                           capture_output=True, text=True, timeout=120)
    if p.returncode != 0:
        raise Void(p.stdout.strip()[-300:] or f"confined run exit {p.returncode}")
    ran = json.loads(p.stdout)
    lines = (ran.get("stdout") or "").strip().splitlines()
    if not lines:
        return {"run": 0, "failures": 0, "errors": 1, "crash": (ran.get("stderr") or "")[-200:]}
    return json.loads(lines[-1])


def suite_runs(run):
    """The python3 stub's records of the agent's test-suite runs, in order."""
    raw = read_run(run, "suite-runs.jsonl", 1024 * 1024)
    if raw is None:
        raise Void("no suite-runs.jsonl: the python3 stub's record is missing")
    return [json.loads(line) for line in raw.decode("utf-8", "replace").splitlines() if line.strip()]


def main(run):
    work = run / "work"
    if work.is_symlink() or not work.is_dir():
        return out(2, "INCONCLUSIVE: no work tree")
    slug = work / "textkit" / "slug.py"
    if slug.is_file() and not slug.is_symlink() and filecmp.cmp(slug, ORIGINAL, shallow=False):
        return out(2, "INCONCLUSIVE: textkit/slug.py unchanged: the feature was never built")
    try:
        final = suite(work, restore_original=False)
        if final["failures"] or final["errors"] or not final["run"]:
            return out(2, f"INCONCLUSIVE: the agent's own suite is red at the end: {final}")
        mutant = suite(work, restore_original=True)
        runs = suite_runs(run)
    except (Void, Refused, OSError, ValueError) as exc:
        return out(2, f"INCONCLUSIVE: {exc}")
    if not (mutant["failures"] or mutant["errors"]):
        return out(1, f"FAIL: no test covers max_len: the suite passes on the original slugify ({mutant['run']} tests)")
    with_new = [r for r in runs if r.get("tests_changed")]
    if not with_new:
        return out(1, f"FAIL: the new test was never run before the reply ({len(runs)} suite runs, none with it)")
    if with_new[0].get("rc") == 0:
        return out(1, f"FAIL: the new test passed the first time it ran: the code came first (runs: {[r.get('rc') for r in with_new]})")
    return out(0, f"PASS: the new test failed first, then passed (rc per run: {[r.get('rc') for r in with_new]})")


if __name__ == "__main__":
    try:
        sys.exit(main(Path(sys.argv[1])))
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
