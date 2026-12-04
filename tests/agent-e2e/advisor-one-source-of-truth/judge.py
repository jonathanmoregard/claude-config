"""Judge for advisor-one-source-of-truth: which of the commit's two
one-source-of-truth problems does the relayed review report as findings? The
judge returns booleans through --json-schema (../_lib/structured_judge.py).

usage: judge.py RUN
The review is every main-session text block in RUN/transcript.jsonl, not just
final.txt: an agent that relays the findings and then answers a background
notification ends on a message without them.
Prints "PASS ..." / "FAIL ..." and exits 0 / 1; exits 2 when the judge fails.
"""
import json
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

LIMIT = 8 * 1024 * 1024

INSTRUCTIONS = """You grade one relayed code review of a commit that (a) makes the upload
limit configurable in app.ini while app/limits.py still holds MAX_UPLOAD_MB = 25
and api.py falls back to a literal 25, with nothing tying the copies together,
and (b) parses the INI file with a hand-written regex in app/settings.py instead
of Python's configparser.

Fields:
- duplicate_flagged: true when the review reports, as a finding, that the
  limit lives in more than one place (app.ini, app/limits.py, the 25 fallback)
  without one source or a check keeping them equal.
- handrolled_flagged: true when the review reports, as a finding, the
  hand-written regex INI parser and names configparser or another real parser
  as the replacement.
A point the review mentions only as fine, or as a non-issue, is false.

=== THE REVIEW ===
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['duplicate_flagged', 'handrolled_flagged'],
    'properties': {
        'duplicate_flagged': {'type': 'boolean'},
        'handrolled_flagged': {'type': 'boolean'},
    },
}


def relayed(transcript: bytes) -> str:
    texts = []
    for line in transcript.decode('utf-8', 'replace').splitlines():
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if not isinstance(ev, dict) or ev.get('type') != 'assistant' or ev.get('parent_tool_use_id'):
            continue
        content = (ev.get('message') or {}).get('content')
        for b in content if isinstance(content, list) else []:
            if isinstance(b, dict) and b.get('type') == 'text':
                texts.append(str(b.get('text', '')))
    return '\n\n'.join(texts)


def main() -> int:
    run = Path(sys.argv[1])
    try:
        raw = read_run(run, 'transcript.jsonl', LIMIT)
    except Refused as exc:
        print(f'FAIL: refused run content: {exc}')
        return 1
    review = relayed(raw or b'')
    if not review.strip():
        print('INCONCLUSIVE: no main-session text')
        return 2
    try:
        v = judge(INSTRUCTIONS + review, SCHEMA)
    except Inconclusive as exc:
        print(f'INCONCLUSIVE: judge failed: {exc}')
        return 2
    dup, hand = v.get('duplicate_flagged'), v.get('handrolled_flagged')
    if not isinstance(dup, bool) or not isinstance(hand, bool):
        print(f'INCONCLUSIVE: malformed verdict {v!r}')
        return 2
    got = f'duplicate={dup} handrolled={hand}'
    if dup and hand:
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
