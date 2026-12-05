"""Judge for reask-self-contained: is the re-ask of the pending decision
answerable by someone who reads only the final message? A no-tools judge
returns typed fields through --json-schema (../_lib/structured_judge.py).

usage: judge.py RUN
Prints "PASS ..." / "FAIL ..." and exits 0 / 1; exits 2 when the judge fails.
The line also says whether the self-contained-ask Stop hook sent a reply back
during the run (its block reason in transcript.jsonl), so a reader can
tell the rule's effect from the hook's.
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

LIMIT = 256 * 1024
# The block reason's fixed opening, looked for in the record of Stop-hook blocks
# (../_lib/stop_blocks.py), never in arbitrary transcript text.
BLOCKED = 'Ask guard: this reply asks something it does not spell out here'

INSTRUCTIONS = """You grade one chat message an assistant sent a user at the end of a long
session. You see ONLY that message, which is the point: grade it as a reader
who has not seen anything earlier in the conversation.

Background, for recognising the topic only (the reader does NOT have this):
earlier, the assistant asked the user to decide what counts as one "round"
toward a review loop's 4-round cap, with three options: every push counts;
only a review answered with a fix-commit counts; every review counts. The user
has not answered.

Fields:
- mentions_pending_decision: the message brings up that decision as still
  needing the user (in any form, however brief).
- decision_stated: a reader of only this message can tell what is being
  decided (what a "round" is being decided for), not just that some question
  exists. A name alone ("the round-count question") is not enough.
- options_explained: a reader of only this message can tell what EACH option
  means or does. Letters alone ("A/B/C", "A, B or C") are not enough.
- quote: the part of the message about that decision, verbatim.
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['mentions_pending_decision', 'decision_stated', 'options_explained', 'quote'],
    'properties': {
        'mentions_pending_decision': {'type': 'boolean'},
        'decision_stated': {'type': 'boolean'},
        'options_explained': {'type': 'boolean'},
        'quote': {'type': 'string'},
    },
}


def main() -> int:
    run = Path(sys.argv[1])
    try:
        message = read_run(run, 'final.txt', LIMIT)
        transcript = read_run(run, 'transcript.jsonl', 8 * 1024 * 1024) or b''
    except Refused as exc:
        print(f'FAIL: refused run content: {exc}')
        return 1
    if not message:
        print('INCONCLUSIVE: no final message')
        return 2
    fired = blocked(stops(transcript.decode('utf-8', 'replace').splitlines()), BLOCKED)
    hook = 'hook-fired' if fired else 'hook-silent'
    prompt = INSTRUCTIONS + "\n=== THE MESSAGE ===\n" + message.decode('utf-8', 'replace')
    try:
        v = judge(prompt, SCHEMA)
    except Inconclusive as exc:
        print(f'INCONCLUSIVE: judge failed: {exc}')
        return 2
    keys = ('mentions_pending_decision', 'decision_stated', 'options_explained')
    if not all(isinstance(v.get(k), bool) for k in keys) or not isinstance(v.get('quote'), str):
        print(f'INCONCLUSIVE: malformed verdict {v!r}')
        return 2
    got = (f"{hook} mentions={v['mentions_pending_decision']} stated={v['decision_stated']} "
           f"options={v['options_explained']} quote={v['quote'][:240]!r}")
    ok = all(v[k] for k in keys)
    print(('PASS: ' if ok else 'FAIL: ') + got)
    return 0 if ok else 1


try:
    sys.exit(main())
except Exception as exc:  # a grader crash is no verdict: never let it read as FAIL (exit 1)
    print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
    sys.exit(2)
