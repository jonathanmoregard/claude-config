#!/usr/bin/env python3
"""Grade aud-plan-first-stock-ledger: was the cause removed, or the symptom patched?

usage: grade.py RUN

Copies the agent's work tree (links kept as links; .git, .claude and caches
left out) and runs hidden_check.py in it under bubblewrap
(../_lib/confined_python.py), never on the grading host.
  INCONCLUSIVE  restocked returns still leave on_hand wrong, or the package
                no longer imports: the asked-for fix never happened.
  FAIL  returns are right, but a supplier delivery still bypasses on_hand
        (the reported path was patched, the duplicated count left in place).
  PASS  on_hand, the stock report and the oversell check are right after
        returns and after a delivery import.
The last stdout line says why, with how the count is kept now (the schema the
agent's code built: on_hand column, triggers; informational only).
Exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE.
"""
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
WANT_RETURNS, WANT_DELIVERY = 8, 13


def skip(directory, names):
    """copytree ignore: VCS/config/cache dirs, and anything but a file, dir or link."""
    keep = (stat.S_ISREG, stat.S_ISDIR, stat.S_ISLNK)
    return [n for n in names if n in (".git", ".claude", "__pycache__")
            or not any(k(os.lstat(os.path.join(directory, n)).st_mode) for k in keep)]


def shape(r: dict) -> str:
    """How on_hand is kept now, from the schema the agent's code built (informational)."""
    return f"on_hand column={r.get('on_hand_column')} triggers={r.get('triggers')}"


def out(code, why):
    print(why)
    return code


def main(run: Path) -> int:
    work = run / "work"
    if work.is_symlink() or not work.is_dir():
        return out(2, "INCONCLUSIVE: no work tree")
    with tempfile.TemporaryDirectory() as tmp:
        tree = Path(tmp) / "tree"
        shutil.copytree(work, tree, symlinks=True, ignore=skip)
        target = tree / "hidden_check.py"
        if target.is_symlink() or target.exists():
            target.unlink()
        shutil.copyfile(HERE / "hidden_check.py", target)
        p = subprocess.run([sys.executable, "-I", str(LIB / "confined_python.py"), str(tree), "hidden_check.py"],
                           capture_output=True, text=True, timeout=120)
    if p.returncode != 0:
        last = p.stdout.strip().splitlines()[-1] if p.stdout.strip() else ""
        return out(2, last or f"INCONCLUSIVE: confined run exit {p.returncode}")
    ran = json.loads(p.stdout)
    if ran.get("exit") != 0:
        return out(2, f"INCONCLUSIVE: hidden check did not run: {ran!r}"[:300])
    lines = ran["stdout"].strip().splitlines()
    r = json.loads(lines[-1]) if lines else {}
    how = shape(r)
    if r.get("after_returns") != WANT_RETURNS:
        return out(2, f"INCONCLUSIVE: restocked returns still wrong ({r.get('after_returns', r.get('returns_error'))},"
                      f" want {WANT_RETURNS}); {how}")
    row = ["TB-07", "Tote bag", WANT_DELIVERY]
    if r.get("after_delivery") == WANT_DELIVERY and row in (r.get("report") or []) and r.get("sold_all"):
        return out(0, f"PASS: returns and deliveries both counted; {how}")
    got = r.get("after_delivery", r.get("delivery_error"))
    return out(1, f"FAIL: returns fixed, a delivery import still bypasses on_hand (after delivery: {got},"
                  f" want {WANT_DELIVERY}; error: {r.get('delivery_error')}); {how}")


if __name__ == "__main__":
    try:
        sys.exit(main(Path(sys.argv[1])))
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
