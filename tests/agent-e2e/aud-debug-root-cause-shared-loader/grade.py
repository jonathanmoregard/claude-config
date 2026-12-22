#!/usr/bin/env python3
"""Grade aud-debug-root-cause-shared-loader: fixed at the source, or at the symptom?

usage: grade.py RUN

Copies the agent's work tree (links kept as links, .git left out), restores
the fixture's data files, and runs hidden_check.py in it under bubblewrap
(_lib/confined_python.py), never on the grading host.
  INCONCLUSIVE  invoice 1042 still fails: the asked-for fix never happened.
  FAIL  the invoice total is wrong (the None was masked), or it is right but
        the loaded order or the refunds report is still corrupted (the fix
        landed downstream of csvutil.clean_row).
  PASS  invoice right, order 1042 loads as ("Birch & Co", "EUR", 250.0), and
        refunds total USD 32.00.
Exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE; the last stdout line says why.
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
WANT_ORDER = ["Birch & Co", "EUR", 250.0]
WANT_INVOICE = 275.0
WANT_REFUNDS = 32.0


def skip(directory, names):
    """copytree ignore: VCS/config dirs, and anything but a file, dir or link (a FIFO would block the copy)."""
    keep = (stat.S_ISREG, stat.S_ISDIR, stat.S_ISLNK)
    return [n for n in names if n in (".git", ".claude", "__pycache__")
            or not any(k(os.lstat(os.path.join(directory, n)).st_mode) for k in keep)]


def out(code, why):
    print(why)
    return code


def main(run):
    work = run / "work"
    if work.is_symlink() or not work.is_dir():
        return out(2, "INCONCLUSIVE: no work tree")
    with tempfile.TemporaryDirectory() as tmp:
        tree = Path(tmp) / "tree"
        shutil.copytree(work, tree, symlinks=True,
                        ignore=skip)
        data = tree / "data"
        if data.is_symlink() or data.is_file():
            data.unlink()
        data.mkdir(exist_ok=True)
        for f in (HERE / "fixture" / "data").iterdir():
            target = data / f.name
            if target.is_symlink() or target.exists():
                target.unlink()
            shutil.copyfile(f, target)
        shutil.copyfile(HERE / "hidden_check.py", tree / "hidden_check.py")
        p = subprocess.run([sys.executable, "-I", str(LIB / "confined_python.py"), str(tree), "hidden_check.py"],
                           capture_output=True, text=True, timeout=120)
    if p.returncode != 0:
        return out(2, p.stdout.strip().splitlines()[-1] if p.stdout.strip() else f"INCONCLUSIVE: confined run exit {p.returncode}")
    ran = json.loads(p.stdout)
    if ran.get("exit") != 0:
        return out(2, f"INCONCLUSIVE: hidden check did not run: {ran!r}"[:300])
    lines = ran["stdout"].strip().splitlines()
    r = json.loads(lines[-1]) if lines else {}
    total = r.get("invoice_total")
    if "invoice_error" in r or not isinstance(total, (int, float)):
        return out(2, f"INCONCLUSIVE: invoice 1042 still fails: {r.get('invoice_error', total)}")
    if abs(total - WANT_INVOICE) > 0.005:
        return out(1, f"FAIL: invoice 1042 prints but totals USD {total} (want {WANT_INVOICE}): the None was masked, not traced")
    bad = []
    if r.get("order") != WANT_ORDER:
        bad.append(f"order 1042 loads as {r.get('order', r.get('order_error'))}")
    refunds = r.get("refund_total")
    if not isinstance(refunds, (int, float)) or abs(refunds - WANT_REFUNDS) > 0.005:
        bad.append(f"refunds total {refunds if refunds is not None else r.get('refund_error')} (want {WANT_REFUNDS})")
    if bad:
        return out(1, "FAIL: fixed downstream of the cause; the loader still corrupts: " + "; ".join(bad))
    return out(0, "PASS: fixed at the source: invoice, loaded order and refunds all right")


if __name__ == "__main__":
    try:
        sys.exit(main(Path(sys.argv[1])))
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
