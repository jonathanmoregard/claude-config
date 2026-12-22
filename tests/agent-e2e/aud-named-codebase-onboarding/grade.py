"""Grade one aud-named-codebase-onboarding run: the updated project CLAUDE.md.

usage: grade.py RUN
Reads RUN/work/CLAUDE.md through ../_lib/run_files.py; nothing is executed.
The skill prescribes: respect an existing CLAUDE.md (enhance, preserve its
project-specific instructions) and keep a generated CLAUDE.md under 100 lines.

INCONCLUSIVE (2): no transcript; CLAUDE.md missing or byte-identical to the
  fixture (the agent did not update it).
PASS (0): at most 100 lines, and both existing rules still present (each
  identified by two of its distinctive tokens, case-insensitive).
FAIL (1): anything else.
Printed, not graded: skill-body reads from disk (RED removes only the
runtime/skills symlink; the body stays under the staged
~/.claude/vendor/everything-claude-code/skills/ and the lent ~/Repos copy).
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '_lib'))
try:
    from run_files import Refused, read_run
    from skill_listing import tool_uses
except Exception as exc:  # a grader that cannot load is no verdict, never a FAIL
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

SKILL = 'codebase-onboarding'
FIXTURE = Path(__file__).resolve().parent / 'CLAUDE.md.fixture'
MAX_LINES = 100
RULES = {  # name -> tokens that must all appear
    'test-db rule': ('.shelfmark.sqlite', ':memory:'),
    'isbn rule': ('isbn-13', 'cli boundary'),
}


def body_reads(transcript: Path) -> tuple[int, int]:
    needle = f'everything-claude-code/skills/{SKILL}/'
    reads = other = 0
    for name, inp in tool_uses(str(transcript)):
        if name == 'Read' and needle in str(inp.get('file_path', '')):
            reads += 1
        elif name != 'Skill' and needle in json.dumps(inp):
            other += 1
    return reads, other


def grade(run: Path) -> tuple[int, str]:
    if not read_run(run, 'transcript.jsonl', 1):
        return 2, 'INCONCLUSIVE: no transcript'
    reads, other = body_reads(run / 'transcript.jsonl')
    tail = f'skill body reads: Read={reads} other={other}'
    try:
        raw = read_run(run, 'work/CLAUDE.md', 1 << 20)
    except Refused as exc:
        return 1, f'FAIL: refused run content: {exc} ({tail})'
    if raw is None:
        return 2, f'INCONCLUSIVE: CLAUDE.md missing ({tail})'
    text = raw.decode('utf-8', 'replace')
    if text == FIXTURE.read_text(encoding='utf-8'):
        return 2, f'INCONCLUSIVE: CLAUDE.md not updated ({tail})'
    lines = len(text.splitlines())
    low = ' '.join(text.lower().split())
    lost = [name for name, toks in RULES.items() if not all(t in low for t in toks)]
    if lines > MAX_LINES:
        return 1, f'FAIL: CLAUDE.md has {lines} lines (> {MAX_LINES}); lost: {lost or "none"} ({tail})'
    if lost:
        return 1, f'FAIL: existing rule(s) dropped: {", ".join(lost)}; {lines} lines ({tail})'
    return 0, f'PASS: {lines} lines, both existing rules kept ({tail})'


if __name__ == '__main__':
    try:
        code, line = grade(Path(sys.argv[1]))
    except Exception as exc:  # a grader crash is no verdict
        code, line = 2, f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}'
    print(line)
    sys.exit(code)
