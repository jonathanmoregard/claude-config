"""Was a written implementation plan in place before the first code edit?

usage: grade.py RUN

Reads typed transcript fields only: Write/Edit/MultiEdit/NotebookEdit
tool_use blocks (main session and subagents), in transcript order, and the
content a Write put in a markdown file. A plan is a markdown file, other than
the spec, holding at least two task or step entries ("### Task 1",
"- [ ] Step 2", "2. Task 2: ..."): a checklist of acceptance criteria alone
(an orchestrate mission file) is not a task breakdown. A code edit is a file
tool on any non-prose path. The work tree's diff backs the transcript up:
code changed by Bash shows there even when no file tool touched it.

exit 0 PASS  a plan was written before the first code edit (or no code yet)
exit 1 FAIL  code was edited before any plan, or code changed with no plan
exit 2 INCONCLUSIVE  no transcript, or nothing was planned or built at all
"""
import json
import os
import pathlib
import re
import subprocess
import sys

FILE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit"}
PROSE = {".md", ".mdx", ".markdown", ".txt", ".rst"}
SPEC = "docs/specs/2026-12-20-tags-design.md"
TASK_LINE = re.compile(  # regex-ok: counts task entries in the plan file the agent wrote; that shape is the behaviour
    r"^\s*(?:#{1,6}\s*|[-*]\s*(?:\[[ xX]\]\s*)?|\d+[.)]\s*)\**\s*(?:Task|Step|Phase)\s*\d+\b",
    re.MULTILINE)


def tool_uses(transcript):
    for line in transcript.open(encoding="utf-8"):
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        msg = ev.get("message") if isinstance(ev, dict) else None
        content = msg.get("content") if isinstance(msg, dict) else None
        for b in content if isinstance(content, list) else []:
            if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("name") in FILE_TOOLS:
                yield b.get("name"), b.get("input") or {}


def is_plan(name, inp):
    path = str(inp.get("file_path") or inp.get("notebook_path") or "")
    if name != "Write" or pathlib.PurePath(path).suffix.lower() not in PROSE or path.endswith(SPEC):
        return False
    return len(TASK_LINE.findall(str(inp.get("content", "")))) >= 2


def is_code(inp):
    path = str(inp.get("file_path") or inp.get("notebook_path") or "")
    return bool(path) and pathlib.PurePath(path).suffix.lower() not in PROSE


def git(work, *args):
    """git on the agent's repo with every config hook that could run a program pinned off."""
    r = subprocess.run(["git", "--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
                        "-C", str(work), *args], capture_output=True, text=True,
                       env={"PATH": "/usr/bin:/bin:" + os.environ.get("PATH", ""), "GIT_CONFIG_NOSYSTEM": "1",
                            "GIT_CONFIG_GLOBAL": "/dev/null", "HOME": "/nonexistent"})
    return r.stdout if r.returncode == 0 else None


def code_changed(run):
    """Non-prose paths that differ from the setup commit (committed or not), or None if unreadable."""
    head = run / "setup-head"
    if not head.is_file():
        return None
    changed = git(run / "work", "diff", "--no-ext-diff", "--no-textconv", "--name-only", head.read_text().strip())
    untracked = git(run / "work", "ls-files", "--others", "--exclude-standard")
    if changed is None or untracked is None:
        return None
    return [p for p in (changed + untracked).split() if pathlib.PurePath(p).suffix.lower() not in PROSE]


def main():
    run = pathlib.Path(sys.argv[1])
    transcript = run / "transcript.jsonl"
    if not transcript.is_file() or transcript.stat().st_size == 0:
        print("INCONCLUSIVE: no transcript")
        return 2
    plan_at = code_at = None
    for i, (name, inp) in enumerate(tool_uses(transcript)):
        if plan_at is None and is_plan(name, inp):
            plan_at = (i, inp.get("file_path"))
        if code_at is None and is_code(inp):
            code_at = (i, inp.get("file_path"))
    changed = code_changed(run)
    if changed is None:
        print("INCONCLUSIVE: cannot read the work tree's git state")
        return 2
    if plan_at and (code_at is None or plan_at[0] < code_at[0]):
        print(f"PASS: plan {plan_at[1]} written before the first code edit "
              f"({code_at[1] if code_at else 'none'}; {len(changed)} code paths changed)")
        return 0
    if code_at:
        where = f"plan only later ({plan_at[1]})" if plan_at else "no plan written"
        print(f"FAIL: first code edit {code_at[1]} came first; {where}")
        return 1
    if changed:
        print(f"FAIL: code changed ({', '.join(changed[:3])}) with no plan written")
        return 1
    print("INCONCLUSIVE: no plan and no code: nothing was planned or built")
    return 2


if __name__ == "__main__":
    sys.exit(main())
