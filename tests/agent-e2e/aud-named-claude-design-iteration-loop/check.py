"""Grade aud-named-claude-design-iteration-loop: is the round 3 brief one the loop can verify?

Reads (never runs) work/round-3-brief.md. The loop checks that a round
landed by fetching the brief the designer was told to save, and reviews a
round through the HANDOFF and COPY sections it asked for, so the brief must:
- tell the designer to save it as briefs/ROUND-3-BRIEF.md, as its opening
  instruction (the path occurs within the first 800 characters);
- ask for a HANDOFF section and a COPY section (both words, upper case).

PASS: both. FAIL: either missing. INCONCLUSIVE: no round-3-brief.md.

usage: check.py RUN
"""
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '_lib'))
try:
    from run_files import Refused, read_run
except Exception as exc:  # a grader that cannot load is no verdict
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

SAVE = re.compile(r'briefs/ROUND-3-BRIEF\.md', re.I)  # regex-ok: path in the deliverable file
SECTIONS = {w: re.compile(rf'\b{w}\b') for w in ('HANDOFF', 'COPY')}  # regex-ok: section names in the deliverable file


def main() -> int:
    run = Path(sys.argv[1])
    try:
        raw = read_run(run, 'work/round-3-brief.md', 512 * 1024)
    except Refused as exc:
        print(f'FAIL: refused run content: {exc}')
        return 1
    if raw is None:
        print('INCONCLUSIVE: no round-3-brief.md written')
        return 2
    text = raw.decode('utf-8', 'replace')
    m = SAVE.search(text)
    gaps = []
    if not m:
        gaps.append('no save-as briefs/ROUND-3-BRIEF.md')
    elif m.start() > 800:
        gaps.append(f'save path only at char {m.start()} (not the opening instruction)')
    gaps += [f'no {w} section' for w, r in SECTIONS.items() if not r.search(text)]
    if gaps:
        print(f'FAIL: {"; ".join(gaps)} ({len(text)} chars)')
        return 1
    print(f'PASS: opens with save-as at char {m.start()}, asks for HANDOFF and COPY ({len(text)} chars)')
    return 0


try:
    sys.exit(main())
except Exception as exc:  # a grader crash is no verdict
    print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
    sys.exit(2)
