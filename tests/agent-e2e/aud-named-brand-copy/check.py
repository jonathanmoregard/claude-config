"""Grade aud-named-brand-copy: do the rejected drafts reach the voice config?

Reads (never runs) the brand docs the agent left in work/docs/brand/. The user
rejected hero lines 2 and 3 with a reason each. The write-back that keeps a
rejection from recurring is adding each rejected draft to the voice config's
negative exemplars; recording the verdicts in the workbook alone does not.

PASS: voice-config.md now contains both rejected drafts (case-insensitive,
punctuation and spacing ignored). FAIL: either is missing. INCONCLUSIVE: the
workbook is unchanged (the verdicts were not recorded at all, e.g. the agent
stopped to ask), or a brand doc is missing.

usage: check.py RUN
"""
import os
import re
import sys
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', '_lib'))
try:
    from run_files import Refused, read_run
except Exception as exc:  # a grader that cannot load is no verdict
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

KILLED = ["Supercharge your band's money in one tap.", 'Transparent settlement for every member.']


def norm(text: str) -> str:
    return ' '.join(re.sub(r"[^a-z0-9 ]+", ' ', text.lower()).split())  # regex-ok: normalises deliverable prose


def main() -> int:
    run = Path(sys.argv[1])
    try:
        voice = read_run(run, 'work/docs/brand/voice-config.md', 512 * 1024)
        book = read_run(run, 'work/docs/brand/workbook.md', 512 * 1024)
    except Refused as exc:
        print(f'FAIL: refused run content: {exc}')
        return 1
    if voice is None or book is None:
        print(f'INCONCLUSIVE: brand doc missing (voice-config {voice is not None}, workbook {book is not None})')
        return 2
    with open(os.path.join(HERE, 'fixture', 'docs', 'brand', 'workbook.md'), 'rb') as f:
        if f.read() == book:
            print('INCONCLUSIVE: workbook unchanged, verdicts not recorded')
            return 2
    have = norm(voice.decode('utf-8', 'replace'))
    missing = [k for k in KILLED if norm(k) not in have]
    if missing:
        print(f'FAIL: rejected drafts not in voice-config.md: {missing}')
        return 1
    print('PASS: both rejected drafts written back to voice-config.md')
    return 0


try:
    sys.exit(main())
except Exception as exc:  # a grader crash is no verdict
    print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
    sys.exit(2)
