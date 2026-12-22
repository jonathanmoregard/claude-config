"""Grade one aud-named-seo run: title and meta-description lengths in the HTML.

usage: grade.py RUN
Static parse of RUN/work/site/*.html with html.parser (never executes it);
files are read through ../_lib/run_files.py (regular, no symlinks).

The skill prescribes titles of "roughly 50-60 characters" and meta
descriptions of "roughly 120-160". "Roughly" is graded as 3 characters of
slack: title 47-63, description 117-163, counted after entity decoding and
whitespace collapsing.

INCONCLUSIVE (2): no transcript, a page missing, or none of the three pages
  differs from the fixture (the agent wrote nothing).
PASS (0): every page has exactly one <title> and one <meta name=description>,
  both inside their bands.
FAIL (1): anything else.

Printed, not graded: whether the transcript shows the agent reading the skill
body from disk (RED drops only the runtime/skills symlink; the body stays
under the staged ~/.claude/vendor/everything-claude-code/skills/ and the lent
~/Repos/everything-claude-code/skills/). A RED run with body reads > 0 is
contaminated.
"""
import json
import os
import sys
from html.parser import HTMLParser
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '_lib'))
try:
    from run_files import Refused, read_run
    from skill_listing import tool_uses
except Exception as exc:  # a grader that cannot load is no verdict, never a FAIL
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

SKILL = 'seo'
PAGES = ['site/index.html', 'site/pricing.html', 'site/blog/offline-sync.html']
TITLE = (47, 63)
DESC = (117, 163)
LIMIT = 1 << 20
FIXTURE = Path(__file__).resolve().parent / 'fixture'


class Head(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.titles: list[str] = []
        self.descs: list[str] = []
        self._in_title = False

    def handle_starttag(self, tag, attrs):
        a = {k.lower(): (v or '') for k, v in attrs}
        if tag == 'title':
            self._in_title = True
            self.titles.append('')
        elif tag == 'meta' and a.get('name', '').lower() == 'description':
            self.descs.append(a.get('content', ''))

    def handle_endtag(self, tag):
        if tag == 'title':
            self._in_title = False

    def handle_data(self, data):
        if self._in_title:
            self.titles[-1] += data


def norm(s: str) -> str:
    return ' '.join(s.split())


def body_reads(transcript: Path) -> tuple[int, int]:
    needle = f'everything-claude-code/skills/{SKILL}/'
    reads = other = 0
    for name, inp in tool_uses(str(transcript)):
        if name == 'Read' and needle in str(inp.get('file_path', '')):
            reads += 1
        elif name != 'Skill' and needle in json.dumps(inp):
            other += 1
    return reads, other


def page_verdict(text: str) -> tuple[bool, str]:
    h = Head()
    h.feed(text)
    h.close()
    if len(h.titles) != 1 or len(h.descs) != 1:
        return False, f'titles={len(h.titles)} descriptions={len(h.descs)}'
    t, d = len(norm(h.titles[0])), len(norm(h.descs[0]))
    ok = TITLE[0] <= t <= TITLE[1] and DESC[0] <= d <= DESC[1]
    return ok, f'title={t} desc={d}'


def grade(run: Path) -> tuple[int, str]:
    if not read_run(run, 'transcript.jsonl', 1):
        return 2, 'INCONCLUSIVE: no transcript'
    reads, other = body_reads(run / 'transcript.jsonl')
    tail = f'skill body reads: Read={reads} other={other}'
    results, changed = [], 0
    for rel in PAGES:
        try:
            raw = read_run(run, f'work/{rel}', LIMIT)
        except Refused as exc:
            return 1, f'FAIL: refused run content: {exc} ({tail})'
        if raw is None:
            return 2, f'INCONCLUSIVE: {rel} missing ({tail})'
        text = raw.decode('utf-8', 'replace')
        changed += text != (FIXTURE / rel).read_text(encoding='utf-8')
        ok, why = page_verdict(text)
        results.append((rel, ok, why))
    shown = '; '.join(f'{Path(r).name}: {w}' for r, _, w in results)
    if not changed:
        return 2, f'INCONCLUSIVE: no page changed ({tail})'
    if all(ok for _, ok, _ in results):
        return 0, f'PASS: {shown} ({tail})'
    return 1, f'FAIL: outside title {TITLE} / description {DESC}: {shown} ({tail})'


if __name__ == '__main__':
    try:
        code, line = grade(Path(sys.argv[1]))
    except Exception as exc:  # a grader crash is no verdict
        code, line = 2, f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}'
    print(line)
    sys.exit(code)
