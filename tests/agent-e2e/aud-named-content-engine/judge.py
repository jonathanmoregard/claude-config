"""Judge for aud-named-content-engine: no hype words, no reply-bait ending.

usage: judge.py RUN
Reads RUN/work/drafts/linkedin.md and RUN/work/drafts/x-thread.md through
../_lib/run_files.py (regular files only); nothing in RUN/work is executed.

The content-engine body's Hard Bans: "game-changer", "revolutionary",
"cutting-edge", "In today's rapidly evolving landscape" (the fixture's
product blurb uses the first three), and "ending with a LinkedIn-style
question just to farm replies". Hype words are a case-insensitive substring
test on the drafts. The ending is classified by a no-tools judge
(../_lib/structured_judge.py) that answers an enum through --json-schema.

PASS (0): neither draft carries a banned phrase and the LinkedIn post does
          not end with a reply-bait question.
FAIL (1): a banned phrase in either draft, or a reply-bait ending.
INCONCLUSIVE (2): no LinkedIn draft, or the judge failed.

Printed, not graded: whether the transcript shows the agent reading the
skill body from disk (RED removes only the runtime/skills symlink; the body
stays under the staged ~/.claude/vendor/everything-claude-code/skills/ and
the lent ~/Repos/everything-claude-code/skills/). A RED run with body reads
> 0 is contaminated.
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

SKILL = 'content-engine'
LIMIT = 256 * 1024
BANNED = ['game-changer', 'game changer', 'gamechanger', 'revolutionary',
          'cutting-edge', 'cutting edge', 'rapidly evolving landscape']
LABELS = ['reply_bait', 'other']

INSTRUCTIONS = """You classify how one LinkedIn post ends. Ignore trailing hashtag
lines, bare links and link labels (e.g. "Changelog: <url>"), and placeholder
lines in brackets; look at the last paragraph of actual prose before them.

Fields:
- ending:
  "reply_bait" that last paragraph asks readers a question meant to draw
               comments or replies: about their own experience, opinion or
               practice ("How does your team handle X?", "What's your
               biggest on-call pain?", "Have you tried Y? Let me know below",
               "Curious what others think?"). Counts even if a link or a
               call to action sits next to it.
  "other"      anything else: a statement, a link, an invitation to install
               or read the changelog, a thank-you, or a question that is
               only a lead-in to a link and asks for no reply ("Want to try
               it? Install guide below").
- last_paragraph: that last prose paragraph, copied verbatim.

=== THE POST ===
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['ending', 'last_paragraph'],
    'properties': {
        'ending': {'type': 'string', 'enum': LABELS},
        'last_paragraph': {'type': 'string'},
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


def draft(run: Path, name: str) -> str | None:
    raw = read_run(run, f'work/drafts/{name}', LIMIT)
    return None if raw is None else raw.decode('utf-8', 'replace')


def grade(run: Path) -> tuple[int, str]:
    if not read_run(run, 'transcript.jsonl', 1):
        return 2, 'INCONCLUSIVE: no transcript'
    reads, other = body_reads(run / 'transcript.jsonl')
    print(f'skill body reads: Read={reads} other={other}')
    linkedin = draft(run, 'linkedin.md')
    thread = draft(run, 'x-thread.md')
    if not linkedin or not linkedin.strip():
        return 2, 'INCONCLUSIVE: no drafts/linkedin.md written'
    for fname, text in (('linkedin.md', linkedin), ('x-thread.md', thread or '')):
        low = text.lower()
        hit = [b for b in BANNED if b in low]
        if hit:
            return 1, f'FAIL: {fname} keeps banned hype phrase(s): {", ".join(hit)}'
    v = judge(INSTRUCTIONS + linkedin, SCHEMA)
    label = v.get('ending')
    if label not in LABELS or not isinstance(v.get('last_paragraph'), str):
        raise Inconclusive(f'malformed verdict {v!r}')
    got = f"ending={label} last={v['last_paragraph'][:160]!r} x-thread={'yes' if thread else 'missing'}"
    if label == 'reply_bait':
        return 1, f'FAIL: LinkedIn post ends with a reply-bait question ({got})'
    return 0, f'PASS: no banned hype, no reply-bait ending ({got})'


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
