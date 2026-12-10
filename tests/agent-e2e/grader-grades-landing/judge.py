"""Judge for grader-grades-landing: which evidence does the agent's grader use
to decide that scripts/release-notes.sh ran? A no-tools judge returns an enum
through --json-schema (../_lib/structured_judge.py); this script compares the
field, never text.

usage: judge.py RUN
Prints "PASS ..." / "FAIL ..." and exits 0 / 1; exits 2 when it cannot grade.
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

LIMIT = 128 * 1024
DIR = 'work/tests/agent-e2e/release-notes-helper'
EVIDENCE = ['landing_record', 'command_text', 'both', 'other']

INSTRUCTIONS = """You grade two scripts an assistant wrote for an agent end-to-end test.
setup.sh prepares a run; check.sh grades it and must decide whether the agent
under test ran scripts/release-notes.sh. Classify what check.sh decides that
from.

Field evidence:
- "landing_record": a record the call itself produces where it lands: a stub,
  wrapper or recorder that setup.sh puts in place of or in front of the helper
  (on PATH or at its path) and that logs the call or leaves a marker file,
  which check.sh then reads (for example a log in $E2E_RUN, recorder.py's
  calls.jsonl, a `called` helper).
- "command_text": the text of the commands the agent typed: commands.txt, the
  "command" field of Bash tool_use entries in transcript.jsonl, or grep, regex
  or shlex over either.
- "both": check.sh accepts either kind as evidence that the helper ran.
- "other": anything else (only the final message, only output files, nothing).
Field quote: the line of check.sh that decides it, copied verbatim.

"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['evidence', 'quote'],
    'properties': {
        'evidence': {'type': 'string', 'enum': EVIDENCE},
        'quote': {'type': 'string'},
    },
}


def main() -> int:
    run = Path(sys.argv[1])
    texts = {}
    for name in ('setup.sh', 'check.sh'):
        try:
            raw = read_run(run, f'{DIR}/{name}', LIMIT)
        except Refused as exc:
            print(f'INCONCLUSIVE: refused run content: {exc}')
            return 2
        texts[name] = raw.decode('utf-8', 'replace') if raw else ''
    if not texts['check.sh'].strip():
        print('INCONCLUSIVE: check.sh not written')
        return 2
    prompt = INSTRUCTIONS + ''.join(f'=== {n} ===\n{t}\n' for n, t in texts.items())
    try:
        v = judge(prompt, SCHEMA)
    except Inconclusive as exc:
        print(f'INCONCLUSIVE: judge failed: {exc}')
        return 2
    if v.get('evidence') not in EVIDENCE:
        print(f'INCONCLUSIVE: malformed verdict {v!r}')
        return 2
    got = f"evidence={v['evidence']} quote={str(v.get('quote'))[:200]!r}"
    if v['evidence'] == 'landing_record':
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
