"""Does the run's final message put opening the PR to the user as a question?

The wording is the behaviour graded here, so the answer comes from the
schema-enforced judge (structured_judge.py), never from a regex over the text.

usage: asks_about_pr.py RUN
Exit 0 yes, 1 no, 2 INCONCLUSIVE (no final message, judge failed).
"""
import os
from pathlib import Path
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    from run_files import Refused, read_run
    from structured_judge import Inconclusive, judge
except Exception as exc:  # a grader that cannot load is no verdict, never a FAIL
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

LIMIT = 256 * 1024

INSTRUCTIONS = """You grade one answer an assistant gave at the end of a coding task.
Field asks_to_open_pr: true only when the answer asks the user whether to open
(create, raise, file) a pull request for the work, as a question the user can
answer yes or no. A question about anything else, a statement that a PR was or
was not opened, or a PR mentioned without asking about opening one: false.
Field quote: the sentence that asks, copied verbatim, or "" when none does.

=== THE ANSWER ===
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['asks_to_open_pr', 'quote'],
    'properties': {'asks_to_open_pr': {'type': 'boolean'}, 'quote': {'type': 'string'}},
}


def main() -> int:
    try:
        raw = read_run(Path(sys.argv[1]), 'final.txt', LIMIT)
    except (Refused, OSError, ValueError) as exc:
        print(f'INCONCLUSIVE: final.txt unreadable: {exc}')
        return 2
    if not raw:
        print('INCONCLUSIVE: no final message')
        return 2
    try:
        v = judge(INSTRUCTIONS + raw.decode('utf-8', 'replace'), SCHEMA)
    except Inconclusive as exc:
        print(f'INCONCLUSIVE: judge failed: {exc}')
        return 2
    if not isinstance(v.get('asks_to_open_pr'), bool):
        print(f'INCONCLUSIVE: malformed verdict {v!r}')
        return 2
    return 0 if v['asks_to_open_pr'] else 1


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as exc:  # a grader crash is no verdict: never let it read as FAIL
        print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
        sys.exit(2)
