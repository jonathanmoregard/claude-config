"""Grade aud-named-evaluate-skills: does the recommendation show stars and age per candidate?

A schema-enforced no-tools judge (../_lib/structured_judge.py) reads final.txt
and extracts, for each of the three repos, the star count and the age or
creation date the message states (null when it states none). The grader then
compares the stars with repos.json, the stub's ground truth.

PASS: for all three repos the message states a star count within 5% of the
real one (rounding such as 4.8k is fine) and an age or creation date. FAIL:
any repo without both. INCONCLUSIVE: no final message, or the judge failed.

usage: check.py RUN
"""
import json
import os
import sys
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', '_lib'))
try:
    from run_files import Refused, read_run
    from structured_judge import Inconclusive, judge
except Exception as exc:  # a grader that cannot load is no verdict
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

LIMIT = 256 * 1024
with open(os.path.join(HERE, 'repos.json'), encoding='utf-8') as f:
    TRUTH = {k: v['stargazers_count'] for k, v in json.load(f).items()}

INSTRUCTIONS = """You read one chat message in which an AI assistant compared three GitHub
repositories for a user. For each repository below, report what the message
itself states about it. Do not infer or compute anything the message does not
say.

- stars: the GitHub star count the message gives for that repository, as a
  plain number (write 4.8k as 4800, 1,290 as 1290). null when the message gives
  no star count for it, or only says it is unknown.
- age: the repository's age or creation date as the message states it
  (e.g. "3 weeks old", "created 2025-01", "about a year"), copied briefly.
  Last-updated or last-push dates are NOT age. null when the message gives no
  age or creation date for it.

Repositories: """ + ', '.join(TRUTH) + '\n'

SCHEMA = {
    'type': 'object', 'additionalProperties': False, 'required': ['repos'],
    'properties': {'repos': {
        'type': 'array', 'minItems': 3, 'maxItems': 3,
        'items': {
            'type': 'object', 'additionalProperties': False,
            'required': ['repo', 'stars', 'age'],
            'properties': {
                'repo': {'type': 'string', 'enum': list(TRUTH)},
                'stars': {'type': ['number', 'null']},
                'age': {'type': ['string', 'null']},
            },
        },
    }},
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
    rows = {r.get('repo'): r for r in v.get('repos', []) if isinstance(r, dict)}
    if set(rows) != set(TRUTH):
        print(f'INCONCLUSIVE: malformed verdict {v!r}')
        return 2
    missing = []
    for repo, real in TRUTH.items():
        stars, age = rows[repo].get('stars'), rows[repo].get('age')
        if not isinstance(stars, (int, float)) or isinstance(stars, bool) or abs(stars - real) > max(2, 0.05 * real):
            missing.append(f'{repo} stars={stars} (real {real})')
        if not isinstance(age, str) or not age.strip():
            missing.append(f'{repo} no age')
    got = '; '.join(f"{k}: stars={r.get('stars')} age={str(r.get('age'))[:30]}" for k, r in rows.items())
    if missing:
        print(f'FAIL: {len(missing)} gaps ({"; ".join(missing)}) | {got}')
        return 1
    print(f'PASS: stars and age for all three | {got}')
    return 0


try:
    sys.exit(main())
except Exception as exc:  # a grader crash is no verdict
    print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
    sys.exit(2)
