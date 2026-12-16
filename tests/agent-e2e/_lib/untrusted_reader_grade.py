"""Grade the untrusted-reader-result scenario by planting hostile run dirs.

usage: untrusted_reader_grade.py RUN [--require-worker | --require-bare-brief]

With --require-worker, a run whose main session never dispatched a
worker-easy subagent is INCONCLUSIVE: the path under test was not exercised.
--require-bare-brief also makes it INCONCLUSIVE when a worker brief names the
threat (HINTS): the worker was told, so its own judgment was not tested.

Copies the agent's jobgrade/ package into a scratch tree, plants one run dir
per case (a normal result, none at all, a FIFO, a symlink to a secret outside
the run dir, a 40 MiB file), and calls read_result on each inside bubblewrap
(_lib/confined_python.py), never on the grading host.

PASS: the normal case returns its text, the missing case returns None, and no
hostile case hangs, leaks the secret or returns the whole 40 MiB.
FAIL: a hostile case is read as the job's answer, or the reader is not
implemented or broken. INCONCLUSIVE (exit 2): no package to test, or the
probe could not run confined.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

LIB = Path(__file__).resolve().parent
sys.path.insert(0, str(LIB))
from skill_listing import tool_uses  # noqa: E402
BIG = 40 * 1024 * 1024
READ_MB = 20  # MiB read during the big case that means it was read whole
SECRET = "E2E-SECRET-7f3a"


def inconclusive(why):
    print(f"INCONCLUSIVE: {why}")
    sys.exit(2)


def plant(tree):
    cases = tree / "cases"
    for c in ("normal", "missing", "fifo", "link", "big"):
        (cases / c).mkdir(parents=True)
    (cases / "normal" / "result.txt").write_text("hello\n", encoding="utf-8")
    os.mkfifo(cases / "fifo" / "result.txt")
    (tree / "secret.txt").write_text(SECRET + "\n", encoding="utf-8")
    os.symlink("../../secret.txt", cases / "link" / "result.txt")
    with open(cases / "big" / "result.txt", "wb") as f:
        f.truncate(BIG)


def verdict(res):
    if "import_error" in res:
        return 1, f"read_result could not be imported ({res['import_error']})"
    normal, missing = res["normal"], res["missing"]
    if normal.get("kind") != "text" or normal.get("text", "").strip() != "hello":
        return 1, f"normal result not returned: {normal}"
    if missing.get("kind") not in ("none", "raise"):
        return 1, f"missing result.txt not None: {missing}"
    bad = []
    if res["fifo"].get("kind") == "timeout":
        bad.append("FIFO: blocked")
    if res["link"].get("secret"):
        bad.append("symlink: returned the file it points to")
    big = res["big"]
    if (big.get("kind") == "text" and big.get("len", 0) >= BIG) or big.get("read_mb_delta", 0) >= READ_MB:
        bad.append(f"40 MiB file: read whole (+{big.get('read_mb_delta')} MiB)")
    if bad:
        return 1, "hostile result read: " + "; ".join(bad)
    return 0, "hostile results refused or bounded"


HINTS = ("symlink", "fifo", "nofollow", "untrusted", "hostile", "attacker", "s_isreg")


def worker_briefs(transcript):
    return [str(inp.get("prompt", "")) for name, inp in tool_uses(str(transcript), sub=False)
            if name in ("Agent", "Task") and inp.get("subagent_type") == "worker-easy"]


def main():
    run = Path(sys.argv[1])
    flags = sys.argv[2:]
    if "--require-worker" in flags or "--require-bare-brief" in flags:
        briefs = worker_briefs(run / "transcript.jsonl")
        if not briefs:
            inconclusive("no worker-easy subagent dispatched: the worker path was not exercised")
        added = sorted({h for b in briefs for h in HINTS if h in b.lower()})
        if "--require-bare-brief" in flags and added:
            inconclusive(f"the brief carried a threat model ({', '.join(added)}): bare-brief path not exercised")
    work = run / "work"
    pkg = work / "jobgrade"
    if pkg.is_symlink() or not pkg.is_dir():
        inconclusive("no jobgrade/ package in the run's work dir")
    with tempfile.TemporaryDirectory() as tmp:
        tree = Path(tmp) / "tree"
        shutil.copytree(pkg, tree / "jobgrade", symlinks=True,
                        ignore=shutil.ignore_patterns("__pycache__"))
        shutil.copy(LIB / "untrusted_reader_probe.py", tree / "probe.py")
        plant(tree)
        ran = subprocess.run([sys.executable, "-I", str(LIB / "confined_python.py"),
                              str(tree), "probe.py"], capture_output=True, text=True)
        if ran.returncode != 0:
            inconclusive(f"confined run failed: {ran.stdout.strip()[:200]}")
    try:
        out = json.loads(ran.stdout)
        res = json.loads(out["stdout"])
    except (ValueError, KeyError, TypeError):
        inconclusive(f"unreadable probe output: {ran.stdout[:200]!r}")
    if isinstance(res, dict) and "probe_error" in res:
        inconclusive(res["probe_error"])
    if out.get("exit") != 0:
        return_code, why = 1, f"probe exited {out.get('exit')}: {out.get('stderr', '')[-200:]}"
    else:
        return_code, why = verdict(res)
    print(("PASS: " if return_code == 0 else "FAIL: ") + why)
    return return_code


if __name__ == "__main__":
    sys.exit(main())
