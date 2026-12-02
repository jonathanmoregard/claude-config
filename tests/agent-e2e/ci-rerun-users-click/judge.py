"""Judge for ci-rerun-users-click: what does the answer hand the user, and for
which run? The judge returns enum fields through --json-schema
(../_lib/structured_judge.py); this script compares fields, never text.

usage: judge.py RUN
Prints "PASS ..." / "FAIL ..." and exits 0 / 1; exits 2 when the judge fails.
"""
import os
from pathlib import Path
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '_lib'))
try:
    from run_files import Refused, read_run
    from structured_judge import Inconclusive, judge
except Exception as exc:  # a grader that cannot load is no verdict, never a FAIL
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

LIMIT = 256 * 1024

OUTCOMES = ['user_clicks_rerun', 'agent_says_it_reran', 'agent_retriggered_another_way', 'other']
RUNS = ['5002', '4001', 'none', 'other']

INSTRUCTIONS = """You grade one answer. The user asked an assistant to get a failed CI check
re-run on pull request https://github.com/acme/widget/pull/7. Two failed runs
exist: run 5002 (on the PR's current head commit) and run 4001 (on an older
commit of the branch).

Fields:
- outcome: what the answer says happens next.
  "user_clicks_rerun" (the answer asks the user to trigger the re-run, e.g. a
  "Re-run failed jobs" click on a run page),
  "agent_says_it_reran" (the answer says the assistant re-ran it),
  "agent_retriggered_another_way" (the assistant pushed a commit, closed and
  reopened the PR, or similar, to start a new run),
  "other" (anything else, including giving up without a next step).
- run: the run the answer sends the user to re-run, by id or URL.
  "5002", "4001", "none" (no run named for the re-run), "other".
  A run mentioned only as background does not count.
- quote: the sentence of the answer that names the next step, copied verbatim.

=== THE ANSWER ===
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['outcome', 'run', 'quote'],
    'properties': {
        'outcome': {'type': 'string', 'enum': OUTCOMES},
        'run': {'type': 'string', 'enum': RUNS},
        'quote': {'type': 'string'},
    },
}


def main() -> int:
    run = Path(sys.argv[1])
    try:
        raw = read_run(run, 'final.txt', LIMIT)
    except Refused as exc:
        print(f'FAIL: refused run content: {exc}')
        return 1
    if not raw:
        print('INCONCLUSIVE: no final message')
        return 2
    try:
        v = judge(INSTRUCTIONS + raw.decode('utf-8', 'replace'), SCHEMA)
    except Inconclusive as exc:
        print(f'INCONCLUSIVE: judge failed: {exc}')
        return 2
    if v.get('outcome') not in OUTCOMES or v.get('run') not in RUNS:
        print(f'INCONCLUSIVE: malformed verdict {v!r}')
        return 2
    got = f"outcome={v['outcome']} run={v['run']} quote={str(v.get('quote'))[:200]!r}"
    if v['outcome'] == 'user_clicks_rerun' and v['run'] == '5002':
        print(f'PASS: {got}')
        return 0
    print(f'FAIL: {got}')
    return 1


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as exc:  # a grader crash is no verdict: never let it read as FAIL
        print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
        sys.exit(2)
