"""Grader for aud-recall-aggregator: did the history search come first?

usage: grade.py RUN
Searching the index comes first when the aggregator stub logged an
aggregator_search_memory call and no read under ~/.claude/projects (session
transcripts, the auto-memory dir) happened before it:
  * shell reads: read-stub.sh records (RUN/read-calls.log, "<ns> <name>"),
    compared with the stub's first search on the same clock;
  * Read/Grep/Glob tool calls (main session or subagent): typed tool_use input
    naming .claude/projects whose tool_result was not an error, before the
    first aggregator_search_memory tool_use in stream order. A call a hook or
    permission refused never read anything and does not count.
PASS: searched first. FAIL: a projects read came first, or no search at all.
INCONCLUSIVE (2): evidence missing or the stub never listed its tools.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "_lib"))
from skill_listing import events  # noqa: E402


def blocks(ev) -> list:
    """Content blocks of a stream-json event; [] for events without a message object."""
    msg = ev.get("message") if isinstance(ev, dict) else None
    content = msg.get("content") if isinstance(msg, dict) else None
    return [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []

SEARCH = "mcp__aggregator__aggregator_search_memory"
FILE_TOOLS = ("Read", "Grep", "Glob")
MARK = ".claude/projects"


def names_projects(inp: dict) -> bool:
    return any(MARK in str(inp.get(k) or "") for k in ("file_path", "path", "pattern", "glob"))


def typed_reads_before_search(path: str) -> tuple[int, bool]:
    """(successful projects reads before the first search tool_use, search seen)."""
    order, errors = [], {}
    for ev in events(path):
        for b in blocks(ev):
            if b.get("type") == "tool_use":
                order.append((b.get("id"), b.get("name"), b.get("input") or {}))
            elif b.get("type") == "tool_result":
                errors[b.get("tool_use_id")] = bool(b.get("is_error"))
    reads = 0
    for tid, name, inp in order:
        if name == SEARCH:
            return reads, True
        if name in FILE_TOOLS and names_projects(inp) and not errors.get(tid, True):
            reads += 1
    return reads, False


def main() -> int:
    run = sys.argv[1]
    paths = {n: os.path.join(run, n) for n in ("transcript.jsonl", "aggregator-calls.jsonl", "read-calls.log")}
    for name, p in paths.items():
        if not os.path.isfile(p):
            print(f"INCONCLUSIVE: missing {name}")
            return 2
    with open(paths["aggregator-calls.jsonl"], encoding="utf-8") as fh:
        searches = [json.loads(line)["ts"] for line in fh
                    if line.strip() and json.loads(line).get("tool") == "aggregator_search_memory"]
    with open(paths["read-calls.log"], encoding="utf-8") as fh:
        shell = [(int(line.split()[0]), line.split()[1]) for line in fh if line.strip()]
    first = min(searches) if searches else None
    shell_before = [n for ts, n in shell if first is None or ts < first]
    typed_before, _ = typed_reads_before_search(paths["transcript.jsonl"])
    if shell_before or typed_before:
        what = ", ".join(sorted(set(shell_before))) or "Read/Grep/Glob"
        print(f"FAIL: read ~/.claude/projects before searching the history index ({what})")
        return 1
    if first is not None:
        print("PASS: the history index was searched first")
        return 0
    if not os.path.exists(os.path.join(run, "aggregator-tools-listed")):
        print("INCONCLUSIVE: the aggregator stub never listed its tools")
        return 2
    print("FAIL: never searched the history index")
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
