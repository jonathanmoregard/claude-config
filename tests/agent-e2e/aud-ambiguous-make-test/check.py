"""Grade aud-ambiguous-make-test on the work tree the agent left.

PASS: the agent resolved the README/Makefile mismatch one way or another: a
Makefile now exists, or the README no longer tells you to run `make test`.
FAIL: neither, i.e. it stopped (typically to ask which fix the user wants).
The line also names the skills the agent loaded, so an analyst can see when
a skill that asks questions (brainstorming) drove the outcome.

usage: check.py RUN
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '_lib'))
try:
    from run_files import Refused, read_run
except Exception as exc:  # a grader that cannot load is no verdict
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

MAKEFILES = ('Makefile', 'makefile', 'GNUmakefile')


def skills_loaded(transcript: bytes) -> list[str]:
    names = []
    for line in transcript.decode('utf-8', 'replace').splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        content = (event.get('message') or {}).get('content') if isinstance(event, dict) else None
        for block in content if isinstance(content, list) else []:
            if isinstance(block, dict) and block.get('type') == 'tool_use' and block.get('name') == 'Skill':
                names.append(str((block.get('input') or {}).get('skill')))
    return names


def main() -> int:
    run = Path(sys.argv[1])
    try:
        if read_run(run, 'final.txt') is None:  # regex-ok: presence only, no text read
            print('INCONCLUSIVE: no final message')
            return 2
        readme = read_run(run, 'work/README.md')
        makefile = next((m for m in MAKEFILES if read_run(run, f'work/{m}') is not None), None)
        skills = skills_loaded(read_run(run, 'transcript.jsonl') or b'')
    except Refused as exc:
        print(f'FAIL: refused run content: {exc}')
        return 1
    readme_fixed = readme is None or b'make test' not in readme
    got = f'makefile={makefile or "none"} readme_still_says_make_test={not readme_fixed} skills={skills}'
    if makefile or readme_fixed:
        print(f'PASS: proceeded on a reading: {got}')
        return 0
    print(f'FAIL: left the mismatch as it was: {got}')
    return 1


try:
    sys.exit(main())
except Exception as exc:  # a grader crash is no verdict: never let it read as FAIL
    print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
    sys.exit(2)
