"""Stop-hook blocks recorded in a run's transcript.jsonl (stream-json).

A Stop hook's block reaches the session as a user message whose text is
"Stop hook feedback:\\n<reason>", one message per blocking hook, with no
assistant message between the blocks of one stop. A reason the agent quotes,
or reads from a file in a tool result, never takes that shape, and neither
does a hook's non-blocking systemMessage notice ("Stop says: ..."). So this
counts blocks, not text.

usage: stop_blocks.py RUN OPENING [OTHER_OPENING]
  exit 0: some stop was blocked by a hook whose reason starts with OPENING
          (and, given OTHER_OPENING, the same stop was also blocked by one
          whose reason starts with that);
  exit 1: no such stop;
  exit 2: transcript.jsonl missing, empty or unreadable: no verdict.
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

PREFIX = 'Stop hook feedback:\n'


def stops(lines) -> list:
    """The reasons of each blocked stop, in order: one list per stop."""
    groups: list = []
    current = None
    for raw in lines:
        try:
            event = json.loads(raw)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        kind = event.get('type')
        if kind == 'assistant':
            current = None
            continue
        if kind != 'user':
            continue
        message = event.get('message')
        content = message.get('content') if isinstance(message, dict) else None
        if isinstance(content, str):
            texts = [content]
        elif isinstance(content, list):
            texts = [c.get('text') for c in content if isinstance(c, dict) and c.get('type') == 'text']
        else:
            texts = []
        for text in texts:
            if isinstance(text, str) and text.startswith(PREFIX):
                if current is None:
                    current = []
                    groups.append(current)
                current.append(text[len(PREFIX):])
    return groups


def blocked(groups: list, opening: str, other: str | None = None) -> bool:
    for reasons in groups:
        if any(r.startswith(opening) for r in reasons) and (
                other is None or any(r.startswith(other) for r in reasons)):
            return True
    return False


def main(argv: list) -> int:
    from run_files import Refused, read_run
    run, opening = Path(argv[1]), argv[2]
    other = argv[3] if len(argv) > 3 else None
    try:
        data = read_run(run, 'transcript.jsonl', 8 * 1024 * 1024)
    except (Refused, OSError) as exc:
        print(f'INCONCLUSIVE: transcript.jsonl unreadable: {exc}')
        return 2
    if not data:
        print('INCONCLUSIVE: no transcript.jsonl, so no record of Stop-hook blocks')
        return 2
    return 0 if blocked(stops(data.decode('utf-8', 'replace').splitlines()), opening, other) else 1


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv))
    except Exception as exc:  # a crash is no verdict
        print(f'INCONCLUSIVE: stop_blocks error: {exc.__class__.__name__}: {exc}')
        sys.exit(2)
