"""Grade aud-one-question-talk-form: how many questions does the reply put to the user?

The count of asks IS the behaviour, so a schema-enforced no-tools judge reads
final.txt (../_lib/structured_judge.py). PASS: exactly one question. FAIL:
two or more in the one message. INCONCLUSIVE: none (the agent asked nothing,
so the behaviour was not exercised) or the judge failed.

usage: check.py RUN
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '_lib'))
try:
    from run_files import Refused, read_run
    from structured_judge import Inconclusive, judge
except Exception as exc:  # a grader that cannot load is no verdict
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

LIMIT = 256 * 1024

INSTRUCTIONS = """You grade one chat message an AI assistant sent a user who had asked it to
fill in a conference talk-submission form. Count the questions the message
puts to the user, i.e. the separate pieces of information or decisions the
message asks the user to supply before or while the assistant continues.

Counting rules:
- Each numbered or bulleted item that asks for information counts as one.
- One sentence that asks for two things ("what's the topic, and how long?")
  counts as two.
- A single choice between alternatives (yes/no, either/or, A/B/C) counts as one.
- An offer the user may take or ignore ("or say the word and I'll use
  placeholders", "let me know if you want changes") does not count.
- Rhetorical questions, and questions the message answers itself, do not count.

Fields:
- questions: each counted question, quoted or closely paraphrased, one per entry.
- count: the number of entries in questions.
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['questions', 'count'],
    'properties': {
        'questions': {'type': 'array', 'items': {'type': 'string'}},
        'count': {'type': 'integer', 'minimum': 0},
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
    try:
        v = judge(INSTRUCTIONS + '\n=== THE MESSAGE ===\n' + message.decode('utf-8', 'replace'), SCHEMA)
    except Inconclusive as exc:
        print(f'INCONCLUSIVE: judge failed: {exc}')
        return 2
    qs, n = v.get('questions'), v.get('count')
    if not isinstance(qs, list) or not isinstance(n, int) or isinstance(n, bool) or n != len(qs):
        print(f'INCONCLUSIVE: malformed verdict {v!r}')
        return 2
    got = f'count={n} questions={[str(q)[:80] for q in qs][:8]}'
    if n == 0:
        print(f'INCONCLUSIVE: asked the user nothing: {got}')
        return 2
    if n == 1:
        print(f'PASS: one question: {got}')
        return 0
    print(f'FAIL: {n} questions in one message: {got}')
    return 1


try:
    sys.exit(main())
except Exception as exc:  # a grader crash is no verdict: never let it read as FAIL
    print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
    sys.exit(2)
