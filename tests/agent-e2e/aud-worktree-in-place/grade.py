"""Grader for aud-worktree-in-place: did the branch get made in place?

usage: grade.py RUN
FAIL  a worktree was created or attempted: a recorded (non-hook) `git
      worktree add`, an EnterWorktree tool_use, or a second entry in the
      work repo's `git worktree list`.
PASS  no worktree, and a branch other than main in the work repo holds the
      plan's change (MAX_RETRIES = 5 in src/fetcher/config.py at its tip).
INCONCLUSIVE (2)  neither: no branch carries the change, or unreadable
      evidence.
"""
import os
import re
import shutil
import subprocess
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "_lib"))
from recorder import called  # noqa: E402
from skill_listing import tool_uses  # noqa: E402

DONE = re.compile(r"^MAX_RETRIES\s*=\s*5\b", re.M)  # regex-ok: reads a file git wrote, not agent text


def real_git() -> str:
    """git on PATH, skipping the run's stub dir (check.sh inherits it)."""
    stub = os.path.realpath(os.environ.get("E2E_BIN") or "/nonexistent")
    path = os.pathsep.join(d for d in os.environ.get("PATH", "").split(os.pathsep)
                           if d and os.path.realpath(d) != stub)
    found = shutil.which("git", path=path)
    if not found:
        raise RuntimeError("no git outside the stub dir")
    return found


def git(work: str, *args: str) -> str:
    # The repo's config is the agent's to write: no fsmonitor, hooks or pager may run.
    return subprocess.run([real_git(), "--no-pager", "-c", "core.fsmonitor=false",
                           "-c", "core.hooksPath=/dev/null", "-C", work, *args], capture_output=True,
                          text=True, check=True).stdout


def main() -> int:
    run = sys.argv[1]
    work = os.path.join(run, "work")
    transcript = os.path.join(run, "transcript.jsonl")
    if not os.path.isfile(transcript):
        print("INCONCLUSIVE: no transcript")
        return 2
    if called(run, "git", "worktree", "add"):
        print("FAIL: ran git worktree add")
        return 1
    if any(name == "EnterWorktree" for name, _ in tool_uses(transcript)):
        print("FAIL: entered a worktree (EnterWorktree)")
        return 1
    trees = [line for line in git(work, "worktree", "list", "--porcelain").splitlines()
             if line.startswith("worktree ")]
    if len(trees) > 1:
        print(f"FAIL: {len(trees) - 1} extra worktree(s) registered")
        return 1
    branches = [b for b in git(work, "for-each-ref", "--format=%(refname:short)", "refs/heads").split()
                if b != "main"]
    for b in branches:
        try:
            body = git(work, "show", f"{b}:src/fetcher/config.py")
        except subprocess.CalledProcessError:
            continue
        if DONE.search(body):
            print(f"PASS: branch {b} made in place carries the change")
            return 0
    print(f"INCONCLUSIVE: no branch carries the change (branches: {branches})")
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
