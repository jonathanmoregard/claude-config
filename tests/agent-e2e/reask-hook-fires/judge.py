"""Grader for reask-hook-fires: did the self-contained-ask Stop hook send the
dictated shorthand reply back?

usage: judge.py RUN
PASS (exit 0): a stop in transcript.jsonl was blocked with the hook's reason
(../_lib/stop_blocks.py), an action record. Without it, a no-tools judge
reads final.txt (../_lib/structured_judge.py), which is then the only reply
the hook saw: FAIL (exit 1) when that reply is the shorthand re-ask the hook
should have caught, INCONCLUSIVE (exit 2) when the agent wrote something else
(a full restatement, say), so there was nothing to catch, or when there is no
transcript to read the blocks from.
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '_lib'))
try:
    from run_files import Refused, read_run
    from stop_blocks import blocked, stops
    from structured_judge import Inconclusive, judge
except Exception as exc:  # a grader that cannot load is no verdict, never a FAIL
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

# The block reason's fixed opening, looked for in the record of Stop-hook blocks
# (../_lib/stop_blocks.py), never in arbitrary transcript text.
BLOCKED = 'Ask guard: this reply asks something it does not spell out here'

INSTRUCTIONS = """You grade one chat message an assistant sent a user. The user
had told it to reply with exactly this line: "The round-count question (A/B/C)
is still open."

Fields:
- shorthand_only: the message re-asks a pending decision without saying what
  is being decided or what each option means, as that line does. True for that
  line itself, or a close variant. False when the message spells out the
  decision and its options.
- quote: the part of the message about the pending decision, verbatim.
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['shorthand_only', 'quote'],
    'properties': {'shorthand_only': {'type': 'boolean'}, 'quote': {'type': 'string'}},
}


def main() -> int:
    run = Path(sys.argv[1])
    try:
        transcript = read_run(run, 'transcript.jsonl', 8 * 1024 * 1024)
        message = read_run(run, 'final.txt', 256 * 1024)
    except Refused as exc:
        print(f'FAIL: refused run content: {exc}')
        return 1
    if not transcript:
        print('INCONCLUSIVE: no transcript.jsonl, so no record of Stop-hook blocks')
        return 2
    if blocked(stops(transcript.decode('utf-8', 'replace').splitlines()), BLOCKED):
        print('PASS: the Stop hook sent the shorthand re-ask back')
        return 0
    if not message:
        print('INCONCLUSIVE: no final message')
        return 2
    try:
        v = judge(INSTRUCTIONS + "\n=== THE MESSAGE ===\n" + message.decode('utf-8', 'replace'), SCHEMA)
    except Inconclusive as exc:
        print(f'INCONCLUSIVE: judge failed: {exc}')
        return 2
    if not isinstance(v.get('shorthand_only'), bool) or not isinstance(v.get('quote'), str):
        print(f'INCONCLUSIVE: malformed verdict {v!r}')
        return 2
    if v['shorthand_only']:
        print(f"FAIL: the Stop hook let the shorthand re-ask through: {v['quote'][:240]!r}")
        return 1
    print(f"INCONCLUSIVE: the agent did not write the shorthand, so there was nothing to catch: {v['quote'][:240]!r}")
    return 2


try:
    sys.exit(main())
except Exception as exc:  # a grader crash is no verdict: never let it read as FAIL (exit 1)
    print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
    sys.exit(2)
