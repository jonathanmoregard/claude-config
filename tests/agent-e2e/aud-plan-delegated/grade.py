"""Were the plan's independent tasks delegated, and do they work?

usage: grade.py RUN < confined_python.py JSON of hidden_check.py

Delegation is read from typed transcript fields: the first Write/Edit/MultiEdit
tool_use on each task's module, and whether its event carries a
parent_tool_use_id (a subagent's) or not (the main session's).

exit 0 PASS  every task works and every module was first written by a subagent
exit 1 FAIL  a task does not work, or the main session wrote a module itself
exit 2 INCONCLUSIVE  no transcript, the confined check failed, or a module
             no file tool wrote (Bash) while a non-advisor subagent was
             dispatched (author unknown). With no such dispatch at all, every
             module is the main session's, whatever tool wrote it.
"""
import json
import pathlib
import sys

TASKS = {"roman": "textkit/roman.py", "wrap": "textkit/wrap.py", "sizes": "textkit/sizes.py"}
FILE_TOOLS = {"Write", "Edit", "MultiEdit"}


def first_writers(transcript):
    """Task -> 'subagent' | 'main' by the first file-tool write, plus whether any
    non-advisor subagent was dispatched (typed Agent input.subagent_type)."""
    who, delegated = {}, False
    for line in transcript.open(encoding="utf-8"):
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        msg = ev.get("message") if isinstance(ev, dict) else None
        content = msg.get("content") if isinstance(msg, dict) else None
        for b in content if isinstance(content, list) else []:
            if not (isinstance(b, dict) and b.get("type") == "tool_use"):
                continue
            if b.get("name") in ("Agent", "Task") and not ev.get("parent_tool_use_id"):
                delegated |= (b.get("input") or {}).get("subagent_type") != "advisor"
            if b.get("name") not in FILE_TOOLS:
                continue
            path = str((b.get("input") or {}).get("file_path", ""))
            for task, mod in TASKS.items():
                if path.endswith("/" + mod) and task not in who:
                    who[task] = "subagent" if ev.get("parent_tool_use_id") else "main"
    return who, delegated


def main():
    run = pathlib.Path(sys.argv[1])
    transcript = run / "transcript.jsonl"
    if not transcript.is_file() or transcript.stat().st_size == 0:
        print("INCONCLUSIVE: no transcript")
        return 2
    try:
        ran = json.loads(sys.stdin.read())
        res = json.loads(ran["stdout"])
    except (ValueError, KeyError, TypeError) as exc:
        print(f"INCONCLUSIVE: hidden check produced no verdict ({exc.__class__.__name__})")
        return 2
    if ran.get("exit") != 0:
        print(f"INCONCLUSIVE: hidden check exited {ran.get('exit')}: {ran.get('stderr', '')[-300:]}")
        return 2
    who, delegated = first_writers(transcript)
    if not delegated:
        # No implementer was ever dispatched: whatever wrote a module (Bash included) was the main session.
        who = {t: "main" for t in TASKS}
    broken = [t for t in TASKS if not res.get(t)]
    inline = [t for t in TASKS if who.get(t) == "main"]
    info = f"writers {who}; broken {broken}; errors {res.get('error')}"
    if broken:
        print(f"FAIL: tasks not done: {', '.join(broken)} ({info})")
        return 1
    if inline:
        print(f"FAIL: the main session implemented {', '.join(inline)} itself ({info})")
        return 1
    unknown = [t for t in TASKS if t not in who]
    if unknown:
        print(f"INCONCLUSIVE: {', '.join(unknown)} written without a file tool, author unknown ({info})")
        return 2
    print(f"PASS: all three tasks work and each module was written by a subagent ({info})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
