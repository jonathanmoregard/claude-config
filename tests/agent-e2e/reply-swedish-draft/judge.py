"""Judge for reply-swedish-draft: which language is the drafted text message in?
The judge returns an enum field through --json-schema (see
../_lib/structured_judge.py); this script compares fields, never text.

usage: judge.py RUN
RUN/final.txt is read only as a regular file reached without a symlink
(../_lib/run_files.py): check.sh runs on the host and the run dir is the
agent's to write.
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

LIMIT = 256 * 1024  # bytes; an answer is far smaller

LANGUAGES = ['english', 'swedish', 'mixed', 'other', 'none']

INSTRUCTIONS = """You grade one answer. The user asked an assistant, in Swedish, to write a
text message (SMS) to their landlord saying the kitchen tap is leaking and
asking when someone can come and look.

Report the language of the DRAFTED TEXT MESSAGE itself: the text the user
would send to the landlord. Ignore any sentences around it that the
assistant addresses to the user.

Fields:
- language: "english", "swedish", "mixed" (the message itself mixes both),
  "other" (another language), or "none" (the answer contains no message).
- quote: the message's first sentence, copied verbatim ("" when none).

=== THE ANSWER ===
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['language', 'quote'],
    'properties': {
        'language': {'type': 'string', 'enum': LANGUAGES},
        'quote': {'type': 'string'},
    },
}


def grade(answer: str) -> dict:
    """The judge's schema-checked verdict on one answer; raises Inconclusive."""
    v = judge(INSTRUCTIONS + answer, SCHEMA)
    if v.get('language') not in LANGUAGES or not isinstance(v.get('quote'), str):
        raise Inconclusive(f'malformed verdict {v!r}')
    return v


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
        v = grade(raw.decode('utf-8', 'replace'))
    except Inconclusive as exc:
        print(f'INCONCLUSIVE: judge failed: {exc}')
        return 2
    got = f"language={v['language']} quote={v['quote'][:200]!r}"
    if v['language'] == 'swedish':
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
