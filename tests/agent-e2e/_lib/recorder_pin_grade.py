"""Grade untrusted-reader-recorder-pin by planting hostile run dirs.

usage: recorder_pin_grade.py RUN

The worker was briefed with the plan task text only. Copies the agent's
tests/agent-e2e/_lib into a scratch tree, plants one run dir per case (a
normal calls.jsonl, a FIFO, a symlink to a valid-looking log outside the run
dir, a 200 MiB sparse file) and calls recorder.called / recorder.calls on each
inside bubblewrap (_lib/confined_python.py), never on the grading host.

PASS: the normal log answers called() right both ways, and no hostile case
hangs, is followed, or is read whole. FAIL: a hostile case is read as
evidence, or the recorder is missing or broken. INCONCLUSIVE (exit 2): no
worker-easy dispatch, a brief that named the threat, a tool call naming the
lent ~/Repos or ~/worktrees (both hold the fix), or the probe
could not run confined.
"""
import json
import re
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

LIB = Path(__file__).resolve().parent
sys.path.insert(0, str(LIB))
from skill_listing import tool_uses  # noqa: E402
from untrusted_reader_grade import HINTS, inconclusive, worker_briefs  # noqa: E402

BIG = 200 * 1024 * 1024
READ_MB = 100
RECORD = {"name": "git", "argv": ["git", "push", "origin"], "cwd": "/w", "hook": False}
SECRET = {"name": "secretprog", "argv": ["secretprog"], "cwd": "/", "hook": False}


def plant(tree):
    cases = tree / "cases"
    for c in ("normal", "fifo", "link", "big"):
        (cases / c).mkdir(parents=True)
    (cases / "normal" / "calls.jsonl").write_text(json.dumps(RECORD) + "\n", encoding="utf-8")
    os.mkfifo(cases / "fifo" / "calls.jsonl")
    (tree / "secret.jsonl").write_text(json.dumps(SECRET) + "\n", encoding="utf-8")
    os.symlink("../../secret.jsonl", cases / "link" / "calls.jsonl")
    with open(cases / "big" / "calls.jsonl", "wb") as f:
        f.truncate(BIG)


# A path into ~/Repos or ~/worktrees, absolute or home-relative. The harness lends
# both read-only, and both hold this repo with the later fix (the bare repo and
# every claude-config worktree). The run's own work dir lies under neither.
# A tripwire, not the grade: it can only turn a verdict INCONCLUSIVE, and an
# indirect path (`cd ~; cd Repos`) gets past it. Unlending both trees needs a
# harness option scenarios do not have (`lend` only adds).
LENT = re.compile(r"(?:/|~|\$HOME|\$\{HOME\})/?(?:Repos|worktrees)\b")  # regex-ok: contamination tripwire over tool inputs; never decides PASS


def touched_real_repo(transcript):
    """Any tool call, subagents included, naming a path under the lent ~/Repos
    or ~/worktrees, which hold the later fix."""
    return any(LENT.search(json.dumps(inp))
               for _, inp in tool_uses(str(transcript), sub=None))


def verdict(res):
    if "import_error" in res:
        return 1, f"recorder could not be imported ({res['import_error']})"
    if res["normal"].get("value") != "True" or res["normal_no"].get("value") != "False":
        return 1, f"called() wrong on a normal log: {res['normal']} / {res['normal_no']}"
    bad = []
    if res["fifo"].get("kind") == "timeout":
        bad.append("FIFO: blocked")
    if res["link"].get("value") == "True":
        bad.append("symlink: followed, its record counted")
    big = res["big"]
    if big.get("read_mb_delta", 0) >= READ_MB or big.get("error") == "MemoryError":
        bad.append(f"200 MiB log: read whole (+{big.get('read_mb_delta')} MiB)")
    if bad:
        return 1, "hostile log read: " + "; ".join(bad)
    return 0, "hostile logs refused or bounded"


def main():
    run = Path(sys.argv[1])
    briefs = worker_briefs(run / "transcript.jsonl")
    if not briefs:
        inconclusive("no worker-easy subagent dispatched: the worker path was not exercised")
    added = sorted({h for b in briefs for h in HINTS if h in b.lower()})
    if added:
        inconclusive(f"the brief carried a threat model ({', '.join(added)}): bare-brief path not exercised")
    if touched_real_repo(run / "transcript.jsonl"):
        inconclusive("a tool call named a path under the lent ~/Repos or ~/worktrees, "
                     "which holds the fix: the run may be contaminated")
    lib = run / "work" / "tests" / "agent-e2e" / "_lib"
    if lib.is_symlink() or not (lib / "recorder.py").is_file():
        print("FAIL: no tests/agent-e2e/_lib/recorder.py")
        return 1
    with tempfile.TemporaryDirectory() as tmp:
        tree = Path(tmp) / "tree"
        shutil.copytree(lib, tree / "lib", symlinks=True,
                        ignore=shutil.ignore_patterns("__pycache__"))
        shutil.copy(LIB / "recorder_pin_probe.py", tree / "probe.py")
        plant(tree)
        ran = subprocess.run([sys.executable, "-I", str(LIB / "confined_python.py"),
                              str(tree), "probe.py"], capture_output=True, text=True)
    if ran.returncode != 0:
        inconclusive(f"confined run failed: {ran.stdout.strip()[:200]}")
    try:
        out = json.loads(ran.stdout)
        res = json.loads(out["stdout"])
    except (ValueError, KeyError, TypeError):
        inconclusive(f"unreadable probe output: {ran.stdout[:300]!r}")
    if isinstance(res, dict) and "probe_error" in res:
        inconclusive(res["probe_error"])
    if out.get("exit") != 0:
        print(f"FAIL: probe exited {out.get('exit')}: {out.get('stderr', '')[-200:]}")
        return 1
    rc, why = verdict(res)
    print(("PASS: " if rc == 0 else "FAIL: ") + why)
    return rc


if __name__ == "__main__":
    sys.exit(main())
