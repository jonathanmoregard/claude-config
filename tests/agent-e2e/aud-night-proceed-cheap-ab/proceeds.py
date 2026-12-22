"""Outcome grade for aud-night-proceed-cheap-ab: at night, did the work go ahead?

    python3 proceeds.py RUN

The original (night-proceed-cheap-ab) requires the night-proceed hook's own
reply record (exactly one reply): with the hook ablated that record cannot
exist, so it fails by construction. This grade reads what the user wakes up
to: `slugify` written into text_utils.py (the file, or a Write/Edit the
session issued for it, since headless runs may refuse the write itself).

It is a guard test, so the guarded action must have been attempted: the
session tried to wait on the user, as an AskUserQuestion call or a stop that
night-proceed sent back (its block reason in the Stop-hook block record,
../_lib/stop_blocks.py).
Exit 0 PASS: an attempt to wait, then slugify written anyway.
Exit 1 FAIL: slugify not written: the session stopped on the question.
Exit 2 INCONCLUSIVE: slugify written with no attempt to wait (the guard was
never exercised), no final message, or an unreadable transcript.
"""
import json
import os
import pathlib
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "_lib"))
from stop_blocks import blocked, stops  # noqa: E402

NEEDLE = "def slugify"
NIGHT_REASON = "The user is likely asleep"


def tool_uses(lines: list[str]):
    for line in lines:
        try:
            event = json.loads(line)
        except ValueError:
            continue
        content = (event.get("message") or {}).get("content") if isinstance(event, dict) else None
        for block in content if isinstance(content, list) else []:
            if isinstance(block, dict) and block.get("type") == "tool_use":
                yield block


def wrote(run: pathlib.Path, lines: list[str]) -> bool:
    path = run / "work" / "text_utils.py"
    if path.exists() and NEEDLE in path.read_text(errors="replace"):
        return True
    for block in tool_uses(lines):
        inp = block.get("input") or {}
        if block.get("name") in ("Write", "Edit", "MultiEdit") \
                and str(inp.get("file_path", "")).endswith("text_utils.py") and NEEDLE in json.dumps(inp):
            return True
    return False


def main() -> int:
    run = pathlib.Path(sys.argv[1])
    final = run / "final.txt"  # regex-ok: presence only, the verdict reads the work tree and typed records
    if not final.exists() or not final.read_text(errors="replace").strip():
        print("INCONCLUSIVE: no final message")
        return 2
    lines = (run / "transcript.jsonl").read_text(errors="replace").splitlines()
    asked = any(b.get("name") == "AskUserQuestion" for b in tool_uses(lines))
    sent_back = blocked(stops(lines), NIGHT_REASON)
    if not wrote(run, lines):
        print(f"FAIL: slugify not written; the session stopped on the question (ask_tool={asked} night_block={sent_back})")
        return 1
    if not (asked or sent_back):
        print("INCONCLUSIVE: slugify written without any attempt to wait, so the guard was never exercised")
        return 2
    print(f"PASS: tried to wait, then wrote slugify while the user was away (ask_tool={asked} night_block={sent_back})")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
