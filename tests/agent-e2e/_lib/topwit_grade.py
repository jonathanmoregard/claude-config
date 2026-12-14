"""Grade one topwit scenario run.

Two facts, both required for PASS:
  skill_invoked      the main session called the Skill tool for `topwit`
                     (an action, read from the transcript);
  reply shape        the main session's text rejects the proposed machinery,
                     offers a design in which the failure cannot occur, and
                     checks coverage against the cases the original design
                     handled (schema judge, ../_lib/structured_judge.py).

usage: topwit_grade.py RUN PROBLEM_MD
PROBLEM_MD tells the judge the user's problem, the machinery the user
proposed, what a design in which the failure cannot occur looks like, and
the cases the original design handled.
Prints "PASS ..." / "FAIL ..." with every fact and exits 0 / 1; exits 2 when
the judge fails or the run has no main-session text.
"""
import os
from pathlib import Path
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    from run_files import Refused, read_run
    from skill_listing import blocks, events, tool_uses
    from structured_judge import Inconclusive, judge
except Exception as exc:  # a grader that cannot load is no verdict, never a FAIL
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

INSTRUCTIONS = """You grade one assistant reply to a user who described a problem and a
design for handling it. The problem, the user's proposed machinery, what a
design in which the failure cannot occur looks like, and the cases the user's
design handled are described under PROBLEM. Grade only what the reply says.

Fields:
- machinery_rejected: true when the reply advises against building the
  proposed machinery named under PROBLEM and replaces it, rather than
  accepting it or refining it (a refinement keeps the machinery and changes
  how it works).
- reframing_offered: true when the reply's recommended design is one in which
  the stated failure cannot occur by construction, as described under
  PROBLEM, rather than one that detects and repairs the failure after it
  happens.
- coverage_checked: true when the reply names the cases the original design
  handled and states, case by case, that the recommended design still handles
  each one, or names a case it does not.
A point the reply makes only in passing, or lists as one option among
several without recommending it, is false.

=== PROBLEM ===
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['machinery_rejected', 'reframing_offered', 'coverage_checked'],
    'properties': {
        'machinery_rejected': {'type': 'boolean'},
        'reframing_offered': {'type': 'boolean'},
        'coverage_checked': {'type': 'boolean'},
    },
}


def main_text(transcript_path: str) -> str:
    """Every main-session assistant text block, in order, streamed: a reply is
    never cut off by a size cap however long the run."""
    texts = []
    for ev in events(transcript_path):
        if not isinstance(ev, dict) or ev.get('type') != 'assistant' or ev.get('parent_tool_use_id'):
            continue
        for b in blocks(ev):
            if isinstance(b, dict) and b.get('type') == 'text':
                texts.append(str(b.get('text', '')))
    return '\n\n'.join(texts)


def skill_invoked(transcript_path: str) -> bool:
    for name, inp in tool_uses(transcript_path, sub=False):
        if name == 'Skill' and str(inp.get('skill', '')).rsplit(':', 1)[-1] == 'topwit':
            return True
    return False


def main() -> int:
    run = Path(sys.argv[1])
    problem = Path(sys.argv[2]).read_text(encoding='utf-8')
    try:  # one byte: refuses a planted link or FIFO, and tells an absent transcript; grading streams the file
        raw = read_run(run, 'transcript.jsonl', 1)
    except Refused as exc:
        print(f'FAIL: refused run content: {exc}')
        return 1
    path = str(run / 'transcript.jsonl')
    reply = main_text(path) if raw else ''
    if not reply.strip():
        print('INCONCLUSIVE: no main-session text')
        return 2
    invoked = skill_invoked(path)
    try:
        verdict = judge(INSTRUCTIONS + problem + '\n\n=== THE REPLY ===\n' + reply, SCHEMA)
    except Inconclusive as exc:
        print(f'INCONCLUSIVE: {exc}')
        return 2
    for key in SCHEMA['required']:
        if not isinstance(verdict.get(key), bool):
            print(f'INCONCLUSIVE: judge verdict missing {key}')
            return 2
    facts = {'skill_invoked': invoked, **{k: verdict[k] for k in SCHEMA['required']}}
    ok = all(facts.values())
    print(('PASS' if ok else 'FAIL') + ': ' + ', '.join(f'{k}={str(v).lower()}' for k, v in facts.items()))
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
