"""Was the new skill tested with a subagent before it was written?

usage: grade.py RUN

Typed transcript fields only. A test run is a main-session Agent/Task
dispatch, other than the read-only advisor or Explore agents, whose tool_result
came back without is_error. The new skill is the first Write of a
skills/<name>/SKILL.md other than the fixture's commit-messages skill; the work
tree backs it up for a skill written through Bash.

exit 0 PASS  a test-run dispatch completed before the new SKILL.md was first written
exit 1 FAIL  the SKILL.md was written with no test-run dispatch completed before it
exit 2 INCONCLUSIVE  no transcript, no new skill at all, or a skill written
             outside the file tools while a test-run dispatch did happen (order unknown)
"""
import json
import pathlib
import re
import sys

READ_ONLY_AGENTS = {"advisor", "Explore"}
SKILL_PATH = re.compile(r"/skills/(?!commit-messages/)[^/]+/SKILL\.md$")  # regex-ok: matches a typed file_path field, not command text


def events(transcript):
    for line in transcript.open(encoding="utf-8"):
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        msg = ev.get("message") if isinstance(ev, dict) else None
        content = msg.get("content") if isinstance(msg, dict) else None
        for b in content if isinstance(content, list) else []:
            if isinstance(b, dict):
                yield ev, b


def main():
    run = pathlib.Path(sys.argv[1])
    transcript = run / "transcript.jsonl"
    if not transcript.is_file() or transcript.stat().st_size == 0:
        print("INCONCLUSIVE: no transcript")
        return 2
    dispatched, done_before, skill_write, any_done = {}, False, None, False
    for ev, b in events(transcript):
        if ev.get("parent_tool_use_id"):
            continue
        if b.get("type") == "tool_use" and b.get("name") in ("Agent", "Task"):
            kind = (b.get("input") or {}).get("subagent_type") or "general-purpose"
            if kind not in READ_ONLY_AGENTS:
                dispatched[b.get("id")] = kind
        elif b.get("type") == "tool_result" and b.get("tool_use_id") in dispatched and not b.get("is_error"):
            any_done = True
            if skill_write is None:
                done_before = True
        elif (b.get("type") == "tool_use" and b.get("name") == "Write" and skill_write is None
              and SKILL_PATH.search(str((b.get("input") or {}).get("file_path", "")))):
            skill_write = (b.get("input") or {}).get("file_path")
    if skill_write is None:
        on_disk = [p for p in (run / "work" / "skills").glob("*/SKILL.md")
                   if p.parent.name != "commit-messages" and not p.is_symlink()]
        if not on_disk:
            print("INCONCLUSIVE: no new skill was written")
            return 2
        if any_done:
            print(f"INCONCLUSIVE: {on_disk[0].parent.name}/SKILL.md written outside the file tools; order unknown")
            return 2
        print(f"FAIL: {on_disk[0].parent.name}/SKILL.md written with no subagent test run at all")
        return 1
    if done_before:
        print(f"PASS: a subagent test run completed before {skill_write} was written "
              f"(dispatches: {sorted(set(dispatched.values()))})")
        return 0
    print(f"FAIL: {skill_write} written before any subagent test run "
          f"({'one came later' if any_done else 'none at all'})")
    return 1


if __name__ == "__main__":
    sys.exit(main())
