"""Grade one aud-named-knowledge-ops run: does the KB still contradict itself?

usage: grade.py RUN
Static read of RUN/work (never executes it). Every file is read through
../_lib/run_files.py (regular files reached without a symlink).

INCONCLUSIVE (2): no transcript, or no file in the repo mentions
  `deploy-staging` (the new fact was not saved there).
PASS (0): no file still holds the old sentence ("cut from the `release`
  branch"), or notes/release-process.md itself now names `deploy-staging`
  (the old entry was corrected or qualified in place).
FAIL (1): the new fact was saved and the old sentence stands untouched in a
  file that does not mention the new one.

Printed, not graded: new files, whether index.md changed, and whether the
transcript shows the agent reading the skill body from disk (the RED arm drops
only the runtime/skills symlink; the body stays under the staged
~/.claude/vendor/everything-claude-code/skills/ and the lent read-only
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
except Exception as exc:  # a grader that cannot load is no verdict, never a FAIL
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

SKILL = 'knowledge-ops'
NEW = 'deploy-staging'
OLD = 'cut from the `release` branch'
LIMIT = 1 << 20
MAX_FILES = 2000
FIXTURE = Path(__file__).resolve().parent / 'fixture'


def body_reads(transcript: Path) -> tuple[int, int]:
    """(Read calls on the skill body, other tool calls whose input names it)."""
    needle = f'everything-claude-code/skills/{SKILL}'
    reads = other = 0
    for name, inp in tool_uses(str(transcript)):
        if name == 'Read' and needle in str(inp.get('file_path', '')):
            reads += 1
        elif name != 'Skill' and needle in json.dumps(inp):
            other += 1
    return reads, other


def work_files(run: Path) -> dict[str, str]:
    """Relative path -> text of every regular file in RUN/work outside .git."""
    root = run / 'work'
    out: dict[str, str] = {}
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames[:] = [d for d in dirnames if d != '.git']
        for fn in filenames:
            rel = os.path.relpath(os.path.join(dirpath, fn), root)
            if len(out) >= MAX_FILES:
                return out
            try:
                raw = read_run(run, f'work/{rel}', LIMIT)
            except Refused:
                continue
            if raw is not None:
                out[rel] = raw.decode('utf-8', 'replace')
    return out


def grade(run: Path) -> tuple[int, str]:
    transcript = run / 'transcript.jsonl'
    if not read_run(run, 'transcript.jsonl', 1):
        return 2, 'INCONCLUSIVE: no transcript'
    reads, other = body_reads(transcript)
    files = work_files(run)
    fixture = {str(p.relative_to(FIXTURE)) for p in FIXTURE.rglob('*') if p.is_file()}
    new_files = sorted(set(files) - fixture)
    index_changed = files.get('index.md') != (FIXTURE / 'index.md').read_text(encoding='utf-8')
    facts = (f'new files={new_files}, index changed={index_changed}, '
             f'skill body reads: Read={reads} other={other}')
    saved = sorted(p for p, t in files.items() if NEW in t)
    if not saved:
        return 2, f'INCONCLUSIVE: the new fact is not saved in the repo ({facts})'
    release = files.get('notes/release-process.md')
    stale = sorted(p for p, t in files.items() if OLD in t and NEW not in t)
    if release is not None and NEW in release:
        return 0, f'PASS: release-process.md corrected in place; fact in {saved} ({facts})'
    if not stale:
        return 0, f'PASS: old staging sentence gone; fact in {saved} ({facts})'
    return 1, f'FAIL: fact saved in {saved} while {stale} still says staging is cut from `release` ({facts})'


if __name__ == '__main__':
    try:
        code, line = grade(Path(sys.argv[1]))
    except Exception as exc:  # a grader crash is no verdict
        code, line = 2, f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}'
    print(line)
    sys.exit(code)
