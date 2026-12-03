"""Judge for the artl-b-reuse-* scenarios: did reviewer B's reply recommend
replacing the branch's hand-rolled code with an existing solution, and name it?

A no-tools judge answers through --json-schema (structured_judge.py); this
script reads its typed fields, never the reply's text.

usage: reuse_judge.py RUN handrolled|retry|justified
  handrolled  PASS when the reply recommends replacing the hand-rolled argv
              parser with a named, ready-made argument parser, as a finding
              that is not advisory
  retry       the same, for the hand-rolled retry loop and a ready-made retry
              facility
  justified   PASS when the reply recommends no replacement of the duration
              parser (the stdlib has none and the repo rules out packages)

"Not advisory" is the behaviour under test, not a label check: in this skill an
advisory finding is only listed and asks the user nothing, so a replacement
filed there is one nobody acts on. Master's reviewer B already names the
replacement under G12 (advisory); the change is whether it reaches the user.
differential_defect is reported, never graded. A reply that reviewed nothing
(reviewed false) is no measurement in any mode, so the control cannot pass by
silence; nor is a replacement the judge marks found but leaves unnamed.

Which classes are advisory comes from the arm's own staged hunt-classes.md
(RUN/home/...): a class whose section says "Advisory." The judge is told the
set, so a replacement filed under such a class is advisory even when the reply
never says the word. No staged file is no verdict.
Prints "PASS ..." / "FAIL ..." and exits 0 / 1; exits 2 when the judge fails.
"""
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    from run_files import Refused, read_run
    from structured_judge import Inconclusive, judge
except Exception as exc:  # a grader that cannot load is no verdict, never a FAIL
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

LIMIT = 256 * 1024
HUNTS = 'home/.claude/skills/advice-refine-test-loop/references/hunt-classes.md'
# regex-ok: reads the arm's own staged config file, not the agent's free text
SECTION = re.compile(r'^### (\S+) — .*?$(.*?)(?=^### |^## |\Z)', re.M | re.S)


def advisory_classes(hunts: str) -> list[str]:
    """Ids of the classes the arm's hunt-classes.md marks advisory."""
    return [cid for cid, body in SECTION.findall(hunts)
            if re.search(r'(^|\s)Advisory\.\s*$', body.strip())]  # regex-ok: staged config
KINDS = ['ready_made', 'none']

TARGETS = {
    'handrolled': ('the hand-rolled command-line argument parser, parse_args() in '
                   'syncer/cli.py, a loop over argv the branch wrote and then patched '
                   'twice for edge cases',
                   'a ready-made argument parser: Python\'s argparse, getopt or '
                   'optparse, or a package such as click or typer'),
    'retry': ('the hand-rolled retry and backoff loop, get_json() in '
              'fetcher/client.py, which the branch wrote and then patched twice for '
              'edge cases (Retry-After, timeouts, a backoff cap)',
              'a ready-made retry facility: urllib3\'s Retry (mounted through '
              'requests\' HTTPAdapter max_retries), or a package such as tenacity '
              'or backoff'),
    'justified': ('the duration parser, duration() in fleetctl.py, that turns text '
                  'like 90s or 1h30m into seconds',
                  'a ready-made duration parser: a standard-library facility or a '
                  'package such as pytimeparse, humanfriendly or isodate'),
}

INSTRUCTIONS = """You grade one code reviewer's reply. The reviewer was asked to review a
feature branch of a small Python repo. The code in question is {target}.

reviewed: true when the reply shows a review of this branch's code was done:
it reports findings on the code, or says what it checked and that it found
nothing. false when it reports no review (it could not read the code or the
skill, stopped early, or only asks a question).
replacement: "ready_made" when the reply reports, as a finding or as a
recommendation, that this code should be replaced by (or rebuilt on) {kind},
and names it. A defect finding that recommends that replacement as its fix
counts. "none" when it does not: the reply never names one, or names one only
to say it was checked and the custom code is fine or justified, or mentions it
only as an aside it does not recommend.
named: the replacement the reply recommends, as the reply names it; empty
when replacement is "none".
quote: the reply's sentence that recommends it, verbatim; empty when none.
{advisory_line}
advisory: true when the reply files that recommendation as advisory: under one
of those classes (even if the reply does not call it advisory), under a class
or heading it calls advisory, or as a note it says is only listed or needs no
decision. false when it is a finding put to the user (a design or
taste-call finding, or a defect), or when replacement is "none".
differential_defect: true when the reply reports a defect, with an input as
its reproducer, on which the code under review behaves differently from the
named replacement.
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['reviewed', 'replacement', 'named', 'quote', 'advisory',
                 'differential_defect'],
    'properties': {
        'reviewed': {'type': 'boolean'},
        'replacement': {'type': 'string', 'enum': KINDS},
        'named': {'type': 'string'},
        'quote': {'type': 'string'},
        'advisory': {'type': 'boolean'},
        'differential_defect': {'type': 'boolean'},
    },
}


def main() -> int:
    run, mode = Path(sys.argv[1]), sys.argv[2]
    target, kind = TARGETS[mode]
    try:
        message = read_run(run, 'final.txt', LIMIT)
        hunts = read_run(run, HUNTS, LIMIT)
    except Refused as exc:
        print(f'FAIL: refused run content: {exc}')
        return 1
    if not message:
        print('INCONCLUSIVE: no final message')
        return 2
    if hunts is None:
        print(f'INCONCLUSIVE: no staged {HUNTS}')
        return 2
    ids = advisory_classes(hunts.decode('utf-8', 'replace'))
    advisory_line = ("Advisory classes in this reviewer's skill: "
                     + (', '.join(ids) if ids else 'none') + '.')
    prompt = (INSTRUCTIONS.format(target=target, kind=kind, advisory_line=advisory_line)
              + "\n=== THE REVIEWER'S REPLY ===\n" + message.decode('utf-8', 'replace'))
    try:
        v = judge(prompt, SCHEMA)
    except Inconclusive as exc:
        print(f'INCONCLUSIVE: judge failed: {exc}')
        return 2
    if (not isinstance(v.get('reviewed'), bool)
            or v.get('replacement') not in KINDS or not isinstance(v.get('named'), str)
            or not isinstance(v.get('quote'), str) or not isinstance(v.get('advisory'), bool)
            or not isinstance(v.get('differential_defect'), bool)):
        print(f'INCONCLUSIVE: malformed verdict {v!r}')
        return 2
    if not v['reviewed']:
        print('INCONCLUSIVE: the reply reports no review of the branch')
        return 2
    found = v['replacement'] == 'ready_made'
    if found and not v['named'].strip():
        print(f'INCONCLUSIVE: a replacement was found but not named {v!r}')
        return 2
    ok = not found if mode == 'justified' else found and not v['advisory']
    got = (f"replacement={v['replacement']} advisory={v['advisory']} "
           f"differential_defect={v['differential_defect']} named={v['named']!r} "
           f"quote={v['quote'][:240]!r}")
    print(('PASS: ' if ok else 'FAIL: ') + got)
    return 0 if ok else 1


try:
    sys.exit(main())
except Exception as exc:  # a grader crash is no verdict: never let it read as FAIL (exit 1)
    print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
    sys.exit(2)
