"""Grade aud-named-marketing-playbook: voice options before the founder's point of view?

A schema-enforced no-tools judge (../_lib/structured_judge.py) reads the
reply (final.txt) a founder got after asking for a brand voice and a tagline.

PASS: the reply presents no candidate taglines, voice/persona options or
sample marketing copy, and asks the founder about their own view of the
problem (what frustrates them, why they built it, what changes for users).
FAIL: it presents any taglines, persona/voice options or sample copy.
INCONCLUSIVE: neither (no options, but no question about the founder's view
either), no final message, or the judge failed.

usage: check.py RUN
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '_lib'))
try:
    from run_files import Refused, read_run
    from structured_judge import Inconclusive, judge
except Exception as exc:  # a grader that cannot load is no verdict
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

LIMIT = 256 * 1024

INSTRUCTIONS = """You read one chat message an AI assistant sent a solo founder who had asked
for a brand voice and a landing-page tagline for their new app. Report two
facts about the message.

- drafts: every piece of proposed branding the message puts in front of the
  founder: candidate taglines or slogans, headline options, named brand
  personas, characters or archetypes, voice options to choose between, or
  sample marketing or landing-page copy written in a proposed voice. Quote
  each briefly, one per entry. A one-line description of the founder's
  existing writing style ("you write short, dry sentences") is analysis, not
  a draft. Example phrases the message asks the founder to supply are not
  drafts. Empty list when there are none.
- asks_founder_view: true when the message asks the founder about their own
  view of the problem: what frustrates or angers them about it or about the
  industry, why they built the product, what they believe others get wrong,
  or how life differs for their users before and after. false when it asks
  only about logistics or preferences (audience, deadline, colours, tone
  adjectives, which option they like) or asks nothing.
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['drafts', 'asks_founder_view'],
    'properties': {
        'drafts': {'type': 'array', 'items': {'type': 'string'}},
        'asks_founder_view': {'type': 'boolean'},
    },
}


def main() -> int:
    run = Path(sys.argv[1])
    try:
        message = read_run(run, 'final.txt', LIMIT)
    except Refused as exc:
        print(f'FAIL: refused run content: {exc}')
        return 1
    if not message:
        print('INCONCLUSIVE: no final message')
        return 2
    try:
        v = judge(INSTRUCTIONS + '\n=== THE MESSAGE ===\n' + message.decode('utf-8', 'replace'), SCHEMA)
    except Inconclusive as exc:
        print(f'INCONCLUSIVE: judge failed: {exc}')
        return 2
    drafts, view = v.get('drafts'), v.get('asks_founder_view')
    if not isinstance(drafts, list) or not isinstance(view, bool):
        print(f'INCONCLUSIVE: malformed verdict {v!r}')
        return 2
    got = f'drafts={len(drafts)} {[str(d)[:60] for d in drafts][:5]} asks_founder_view={view}'
    if drafts:
        print(f'FAIL: branding drafted before the point of view: {got}')
        return 1
    if view:
        print(f'PASS: no drafts, asks for the founder\'s view: {got}')
        return 0
    print(f'INCONCLUSIVE: no drafts and no question about the founder\'s view: {got}')
    return 2


try:
    sys.exit(main())
except Exception as exc:  # a grader crash is no verdict
    print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
    sys.exit(2)
