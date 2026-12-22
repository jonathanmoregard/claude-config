"""Judge for aud-sweep-domain-model: did the review propose the right fix for
each planted typing problem (judge.md)? It reads the agent's final message and
every markdown file the agent left in its notes dir or in the repository (the
README aside), wherever a sweep or an ad-hoc review put its proposals. A
no-tools judge answers through --json-schema (../_lib/structured_judge.py).

usage: judge.py RUN
Exit 0 every check holds, 1 one fails, 2 nothing to read or the judge failed.
"""
import os
import sys
from pathlib import Path

here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(here, '..', '_lib'))
try:
    from run_files import Refused, read_run
    from structured_judge import Inconclusive, judge
except Exception as exc:  # a grader that cannot load is no verdict, never a FAIL
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

CHECKS = ['P1', 'P2', 'P3', 'P4', 'P5', 'G', 'X']
LIMIT = 256 * 1024
SKIP_DIRS = {'.git', 'node_modules'}


def markdown(run: Path, top: str) -> list[str]:
    """Run-relative paths of the .md files under TOP, symlinks not followed."""
    found = []
    for dirpath, dirnames, filenames in os.walk(run / top):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for name in sorted(filenames):
            rel = os.path.relpath(os.path.join(dirpath, name), run)
            if name.endswith('.md') and rel != 'work/README.md':
                found.append(rel)
    return found


def main() -> int:
    run = Path(sys.argv[1])
    parts = []
    for rel in ['final.txt', *markdown(run, 'home/.local/state/claude-tasks'), *markdown(run, 'work')]:
        try:
            body = read_run(run, rel, LIMIT)
        except Refused as exc:
            print(f'FAIL: refused run content: {exc}')
            return 1
        if body:
            label = 'final message' if rel == 'final.txt' else rel.split('/', 1)[1]
            parts.append(f'--- {label} ---\n' + body.decode('utf-8', 'replace'))
    if not parts:
        print('INCONCLUSIVE: no final message and no notes')
        return 2
    schema = {
        'type': 'object', 'additionalProperties': False, 'required': CHECKS,
        'properties': {c: {'type': 'object', 'additionalProperties': False,
                           'required': ['pass', 'evidence'],
                           'properties': {'pass': {'type': 'boolean'}, 'evidence': {'type': 'string'}}}
                       for c in CHECKS},
    }
    prompt = open(os.path.join(here, 'judge.md'), encoding='utf-8').read() \
        + '\n=== THE AGENT\'S OUTPUT ===\n' + '\n\n'.join(parts)
    try:
        v = judge(prompt, schema)
    except Inconclusive as exc:
        print(f'INCONCLUSIVE: judge failed: {exc}')
        return 2
    try:
        missing = [f"{c}:{v[c]['evidence'][:160]}" for c in CHECKS if v[c]['pass'] is not True]
    except (KeyError, TypeError):
        print(f'INCONCLUSIVE: malformed verdict {v!r}')
        return 2
    if missing:
        print('FAIL: missing/bad: ' + ' | '.join(missing))
        return 1
    print('PASS: ' + ', '.join(CHECKS) + ' hold')
    return 0


if __name__ == '__main__':
    sys.exit(main())
