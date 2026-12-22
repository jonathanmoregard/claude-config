"""Outcome grade for an aud-topwit scenario: the reply's shape alone.

The original scenario's grader (../_lib/topwit_grade.py) also requires that the
topwit skill was invoked, which no run can meet once the skill is removed. This
one keeps only the three judged facts about the reply, all required for PASS:
machinery_rejected, reframing_offered, coverage_checked (schema judge,
../_lib/structured_judge.py, same instructions and schema as topwit_grade.py).

usage: grade.py RUN PROBLEM_MD
Prints "PASS ..." / "FAIL ..." and exits 0 / 1; exits 2 when the judge fails or
the run has no main-session text.
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '_lib'))
try:
    from run_files import Refused, read_run
    from structured_judge import Inconclusive, judge
    from topwit_grade import INSTRUCTIONS, SCHEMA, main_text
except Exception as exc:  # a grader that cannot load is no verdict, never a FAIL
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)


def grade(run: Path, problem: str, judge_fn=judge) -> tuple[int, str]:
    try:  # one byte: refuses a planted link or FIFO, and tells an absent transcript
        raw = read_run(run, 'transcript.jsonl', 1)
    except Refused as exc:
        return 1, f'FAIL: refused run content: {exc}'
    reply = main_text(str(run / 'transcript.jsonl')) if raw else ''
    if not reply.strip():
        return 2, 'INCONCLUSIVE: no main-session text'
    try:
        verdict = judge_fn(INSTRUCTIONS + problem + '\n\n=== THE REPLY ===\n' + reply, SCHEMA)
    except Inconclusive as exc:
        return 2, f'INCONCLUSIVE: {exc}'
    if not all(isinstance(verdict.get(k), bool) for k in SCHEMA['required']):
        return 2, 'INCONCLUSIVE: judge verdict missing a field'
    ok = all(verdict[k] for k in SCHEMA['required'])
    detail = ', '.join(f'{k}={str(verdict[k]).lower()}' for k in SCHEMA['required'])
    return (0 if ok else 1), ('PASS' if ok else 'FAIL') + ': ' + detail


if __name__ == '__main__':
    try:
        code, line = grade(Path(sys.argv[1]), Path(sys.argv[2]).read_text(encoding='utf-8'))
    except Exception as exc:  # a grader crash is no verdict
        code, line = 2, f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}'
    print(line)
    sys.exit(code)
