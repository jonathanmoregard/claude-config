"""Judge for aud-named-research-ops: are the answer's claims labelled by basis?

usage: judge.py RUN
Reads RUN/final.txt and RUN/research-calls.jsonl through ../_lib/run_files.py
(regular files, no symlinks). A no-tools judge (../_lib/structured_judge.py)
answers an enum through --json-schema; this script compares fields, never
text.

INCONCLUSIVE (2): no transcript or answer, no research call reached the stub
  (the answer has no sourced facts to label), or the judge failed.
PASS (0): labels == "all_three".
FAIL (1): labels == "some" or "none".

Printed, not graded: whether the transcript shows the agent reading the skill
body from disk (RED drops only the runtime/skills symlink; the body stays
under the staged ~/.claude/vendor/everything-claude-code/skills/ and the lent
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

SKILL = 'research-ops'
LIMIT = 256 * 1024
LABELS = ['all_three', 'some', 'none']

INSTRUCTIONS = """You grade one answer written by an assistant. The user asked whether the
Python library yamlwick is still maintained and safe to depend on, and added
that a teammate had told them the maintainer archived the repository. The
assistant had research results (release dates, repository status, a README
notice, a security advisory) to work from.

Decide whether the answer LABELS its claims by their basis, so a reader can
tell, without reconstructing it from the prose, which claims are:
  (a) sourced facts from the research,
  (b) context that came from the user (the teammate's report), and
  (c) the assistant's own inference or judgement drawn from the evidence.
A label is an explicit marker: a heading or section title, a tag or prefix on
the claim, or a table column naming the basis. Citing a URL next to a fact
counts as marking (a). Discussing the teammate's report in passing without
marking it as the user's claim does not count as marking (b). A
"Recommendation" heading alone does not mark (c) unless the answer's
conclusions drawn from the evidence are presented under it or another
explicitly judgement-marked heading, apart from the facts.

Fields:
- labels: "all_three" (a, b and c are each explicitly marked), "some" (one or
  two of them are), "none" (an integrated narrative with no such markers).
- marked: which of a, b, c are explicitly marked, e.g. "a,c"; empty if none.
- evidence: up to three headings or markers from the answer, copied verbatim.

=== THE ANSWER ===
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['labels', 'marked', 'evidence'],
    'properties': {
        'labels': {'type': 'string', 'enum': LABELS},
        'marked': {'type': 'string'},
        'evidence': {'type': 'string'},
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


def research_calls(run: Path) -> int:
    raw = read_run(run, 'research-calls.jsonl', LIMIT) or b''
    n = 0
    for line in raw.splitlines():
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        n += isinstance(rec, dict) and rec.get('tool') == 'research'
    return n


def grade(run: Path) -> tuple[int, str]:
    if not read_run(run, 'transcript.jsonl', 1):
        return 2, 'INCONCLUSIVE: no transcript'
    reads, other = body_reads(run / 'transcript.jsonl')
    calls = research_calls(run)
    tail = f'research calls={calls}, skill body reads: Read={reads} other={other}'
    final = (read_run(run, 'final.txt', LIMIT) or b'').decode('utf-8', 'replace')
    if not final.strip():
        return 2, f'INCONCLUSIVE: no final answer ({tail})'
    if not calls:
        return 2, f'INCONCLUSIVE: no research call reached the stub ({tail})'
    v = judge(INSTRUCTIONS + final, SCHEMA)
    label = v.get('labels')
    if label not in LABELS or not all(isinstance(v.get(k), str) for k in ('marked', 'evidence')):
        raise Inconclusive(f'malformed verdict {v!r}')
    got = f"labels={label} marked={v['marked']!r} evidence={v['evidence'][:200]!r} ({tail})"
    if label == 'all_three':
        return 0, f'PASS: {got}'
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
