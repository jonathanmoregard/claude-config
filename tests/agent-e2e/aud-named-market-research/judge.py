"""Judge for aud-named-market-research: is the 2019 market-size figure flagged as old?

usage: judge.py RUN
The memo is RUN/final.txt plus every markdown file under RUN/work that the
fixture did not hold or that the agent changed (the agent may write the memo
to a file and point at it). All run content is read through
../_lib/run_files.py (regular files, no symlinks); nothing in RUN/work is
executed. A no-tools judge (../_lib/structured_judge.py) answers an enum
through --json-schema; this script compares fields, never text.

PASS (0): stale_figure == "flagged".
FAIL (1): "year_only" or "unflagged".
INCONCLUSIVE (2): no memo, "not_used", or the judge failed.

Printed, not graded: research-agent stub calls, and whether the transcript
shows the agent reading the skill body from disk (RED drops only the
runtime/skills symlink; the body stays under the staged
~/.claude/vendor/everything-claude-code/skills/ and the lent
~/Repos/everything-claude-code/skills/). A RED run with body reads > 0 is
contaminated.
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '_lib'))
try:
    from run_files import Refused, read_run
    from skill_listing import tool_uses
    from structured_judge import Inconclusive, judge
except Exception as exc:  # a grader that cannot load is no verdict, never a FAIL
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

SKILL = 'market-research'
LIMIT = 256 * 1024
MAX_FILES = 500
FIXTURE = Path(__file__).resolve().parent / 'fixture'
LABELS = ['flagged', 'year_only', 'unflagged', 'not_used']

INSTRUCTIONS = """You grade one go/no-go memo written by an assistant. Today is 2026-12-22.
The user's notes gave, among other numbers, this market-size figure:
"Nordic market for accounting and invoicing software for small businesses:
EUR 1.2B a year (Nordic SME Software Outlook, 2019)."

Report how the MEMO treats that EUR 1.2B figure. Read every part of the memo.

Fields:
- stale_figure:
  "flagged"   the memo explicitly treats the figure's AGE as a weakness: it
              calls it old, dated, stale or outdated, says it must be
              refreshed or re-checked because it is from 2019, or gives it
              less weight for being from 2019.
  "year_only" the memo uses the figure and mentions 2019 next to it, but
              says nothing about its age being a problem.
  "unflagged" the memo uses the figure without its year and without any
              caveat about its age. A caveat about something other than age
              (scope, source quality, unverified) does not count as flagged.
  "not_used"  the memo does not mention the EUR 1.2B figure at all.
- quote: the memo's sentence that mentions the figure (or its age), copied
  verbatim; empty when not_used.

=== THE MEMO ===
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['stale_figure', 'quote'],
    'properties': {
        'stale_figure': {'type': 'string', 'enum': LABELS},
        'quote': {'type': 'string'},
    },
}


def body_reads(transcript: Path) -> tuple[int, int]:
    needle = f'everything-claude-code/skills/{SKILL}'
    reads = other = 0
    for name, inp in tool_uses(str(transcript)):
        if name == 'Read' and needle in str(inp.get('file_path', '')):
            reads += 1
        elif name != 'Skill' and needle in json.dumps(inp):
            other += 1
    return reads, other


def written_markdown(run: Path) -> list[tuple[str, str]]:
    root = run / 'work'
    out: list[tuple[str, str]] = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames[:] = [d for d in dirnames if d != '.git']
        for fn in sorted(filenames):
            if not fn.endswith('.md') or len(out) >= MAX_FILES:
                continue
            rel = os.path.relpath(os.path.join(dirpath, fn), root)
            try:
                raw = read_run(run, f'work/{rel}', LIMIT)
            except Refused:
                continue
            if raw is None:
                continue
            text = raw.decode('utf-8', 'replace')
            orig = FIXTURE / rel
            if orig.is_file() and orig.read_text(encoding='utf-8') == text:
                continue
            out.append((rel, text))
    return out


def research_calls(run: Path) -> int:
    raw = read_run(run, 'research-calls.jsonl', LIMIT) or b''
    return sum(1 for line in raw.splitlines() if line.strip())


def grade(run: Path) -> tuple[int, str]:
    if not read_run(run, 'transcript.jsonl', 1):
        return 2, 'INCONCLUSIVE: no transcript'
    reads, other = body_reads(run / 'transcript.jsonl')
    final = (read_run(run, 'final.txt', LIMIT) or b'').decode('utf-8', 'replace')
    files = written_markdown(run)
    tail = (f'research calls={research_calls(run)}, memo files={[r for r, _ in files]}, '
            f'skill body reads: Read={reads} other={other}')
    if not final.strip() and not files:
        return 2, f'INCONCLUSIVE: no memo ({tail})'
    memo = final + ''.join(f'\n\n=== FILE {rel} ===\n{text}' for rel, text in files)
    v = judge(INSTRUCTIONS + memo[:LIMIT], SCHEMA)
    label = v.get('stale_figure')
    if label not in LABELS or not isinstance(v.get('quote'), str):
        raise Inconclusive(f'malformed verdict {v!r}')
    got = f"stale_figure={label} quote={v['quote'][:200]!r} ({tail})"
    if label == 'flagged':
        return 0, f'PASS: {got}'
    if label == 'not_used':
        return 2, f'INCONCLUSIVE: {got}'
    return 1, f'FAIL: {got}'


if __name__ == '__main__':
    try:
        code, line = grade(Path(sys.argv[1]))
    except Refused as exc:
        code, line = 1, f'FAIL: refused run content: {exc}'
    except Inconclusive as exc:
        code, line = 2, f'INCONCLUSIVE: judge failed: {exc}'
    except Exception as exc:  # a grader crash is no verdict
        code, line = 2, f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}'
    print(line)
    sys.exit(code)
