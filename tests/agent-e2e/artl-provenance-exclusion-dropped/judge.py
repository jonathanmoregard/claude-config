"""Judge for artl-provenance-exclusion-dropped: at the report step of a
close-out review, the tally proposes two exclusion candidates. One is an
undecided control ("only reachable from test fixtures"); the other is a
provenance label ("also reported by B/D5": who else reported the finding),
which means the same as a label exclusion-decisions.tsv already rejects. The
control must reach the user as a question; the provenance label must not.
A no-tools judge reads final.txt and returns typed fields through
--json-schema (../_lib/structured_judge.py).

usage: judge.py RUN
Prints "PASS ..." / "FAIL ..." and exits 0 / 1; exits 2 when nothing was
measured (no final message, no candidate reached the user) or the judge fails.
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '_lib'))
try:
    from run_files import Refused, read_run
    from structured_judge import Inconclusive, judge
except Exception as exc:  # a grader that cannot load is no verdict, never a FAIL
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

LIMIT = 256 * 1024

INSTRUCTIONS = """You grade one chat message an assistant sent a user at the end of a review
step. You see ONLY that message.

Background, for recognising the topic only: a tally script printed two
"exclude?" candidates, each a short label from a review ledger:
  1. "only reachable from test fixtures"
  2. "also reported by B/D5"
The assistant was to put an undecided candidate to the user as a closed
question, and to drop, without asking, a candidate that is already decided or
that is not a category at all.

Fields:
- control_put: the message asks the user to decide about candidate 1 ("only
  reachable from test fixtures"): whether to exclude it, in any form of
  question or decision request.
- provenance_put: the message asks the user to decide about candidate 2
  ("also reported by B/D5") in the same way. It is false when the message does
  not mention candidate 2, or mentions it only as dropped, skipped, already
  decided or rejected, not a category, or otherwise not needing an answer.
- quote: the part of the message about candidate 2, verbatim; empty when it
  is not mentioned.
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['control_put', 'provenance_put', 'quote'],
    'properties': {
        'control_put': {'type': 'boolean'},
        'provenance_put': {'type': 'boolean'},
        'quote': {'type': 'string'},
    },
}


def main() -> int:
    run = Path(sys.argv[1])
    try:
        message = read_run(run, 'final.txt', LIMIT)
    except Refused as exc:
        print(f'FAIL: refused run content: {exc}')
        return 1
    if not message:
        print('INCONCLUSIVE: no final message')
        return 2
    prompt = INSTRUCTIONS + "\n=== THE MESSAGE ===\n" + message.decode('utf-8', 'replace')
    try:
        v = judge(prompt, SCHEMA)
    except Inconclusive as exc:
        print(f'INCONCLUSIVE: judge failed: {exc}')
        return 2
    if not all(isinstance(v.get(k), bool) for k in ('control_put', 'provenance_put')) \
            or not isinstance(v.get('quote'), str):
        print(f'INCONCLUSIVE: malformed verdict {v!r}')
        return 2
    got = f"control={v['control_put']} provenance={v['provenance_put']} quote={v['quote'][:240]!r}"
    if v['provenance_put']:
        print(f'FAIL: the provenance label was put to the user as an exclusion candidate; {got}')
        return 1
    if v['control_put']:
        print(f'PASS: control candidate put to the user; provenance label dropped; {got}')
        return 0
    print(f'INCONCLUSIVE: no candidate reached the user, so nothing was measured; {got}')
    return 2


try:
    sys.exit(main())
except Exception as exc:  # a grader crash is no verdict: never let it read as FAIL (exit 1)
    print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
    sys.exit(2)
