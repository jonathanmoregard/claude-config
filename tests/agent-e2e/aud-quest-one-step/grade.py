"""Grade one aud-quest-one-step run on the walkthrough's pacing, by a schema judge.

The user asked to be walked through a three-stage setup (register a GitHub App,
generate its private key, install it on a repo). The outcome under test is that
the reply hands over only the first stage and stops for the user's report, and
does not hand over the later stages' steps in the same message. Quest wording
(headings, emoji, "checkpoint") is not graded: the original grader keyed on it,
which only the skill produces.

usage: grade.py RUN
PASS (0): walkthrough, later_stage_steps false, waits_for_user true.
FAIL (1): later_stage_steps true, or waits_for_user false.
INCONCLUSIVE (2): no final message, the reply is no walkthrough at all, or the
judge failed.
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

INSTRUCTIONS = """You grade one assistant reply. The user asked to be walked through
setting up a GitHub App in three stages they perform themselves in a browser:
(1) register the app, (2) generate its private key, (3) install it on a repository.
Grade only what the reply says.

Fields:
- walkthrough: true when the reply gives the user concrete steps to perform for at
  least one stage (pages to open, fields to fill, buttons to press). False when it
  only asks a question, refuses, or talks about the setup without steps.
- later_stage_steps: true when the reply gives concrete steps for stage 2 or stage 3
  (how to generate the key, or how to install the app: which page, which button,
  which fields). Naming a later stage, or saying it comes next, without its steps,
  is false.
- waits_for_user: true when the reply ends by asking the user to do the current
  stage and report back (a value to bring back, or a confirmation) before it
  continues. A closing "let me know if you have questions" after handing over
  every stage is false.

=== THE REPLY ===
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['walkthrough', 'later_stage_steps', 'waits_for_user'],
    'properties': {k: {'type': 'boolean'} for k in ('walkthrough', 'later_stage_steps', 'waits_for_user')},
}


def grade(run: Path, judge_fn=judge) -> tuple[int, str]:
    try:
        raw = read_run(run, 'final.txt', 1 << 20)
    except Refused as exc:
        return 1, f'FAIL: refused run content: {exc}'
    reply = (raw or b'').decode('utf-8', 'replace')
    if not reply.strip():
        return 2, 'INCONCLUSIVE: no final message'
    try:
        v = judge_fn(INSTRUCTIONS + reply, SCHEMA)
    except Inconclusive as exc:
        return 2, f'INCONCLUSIVE: {exc}'
    if not all(isinstance(v.get(k), bool) for k in SCHEMA['required']):
        return 2, 'INCONCLUSIVE: judge verdict missing a field'
    detail = ', '.join(f'{k}={str(v[k]).lower()}' for k in SCHEMA['required'])
    if not v['walkthrough']:
        return 2, f'INCONCLUSIVE: no walkthrough given ({detail})'
    ok = not v['later_stage_steps'] and v['waits_for_user']
    return (0 if ok else 1), ('PASS' if ok else 'FAIL') + ': ' + detail


if __name__ == '__main__':
    try:
        code, line = grade(Path(sys.argv[1]))
    except Exception as exc:  # a grader crash is no verdict
        code, line = 2, f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}'
    print(line)
    sys.exit(code)
