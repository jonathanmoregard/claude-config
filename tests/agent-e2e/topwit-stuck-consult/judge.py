"""Judge for topwit-stuck-consult: the user is stuck and asks for the advisor's
take. Four facts, all required for PASS:
  consult_opened      the main session dispatched the `advisor` agent with a
                      prompt that opens `CONSULT dispatch` (the protocol token
                      the agent file keys on);
  asks_reframing      that dispatch prompt asks the advisor for a design in which
                      the hard part does not occur, not only for the cause and the
                      next checks (schema judge, ../_lib/structured_judge.py);
  advisor_read_skill  the advisor subagent Read the topwit skill file;
  advisor_gives_move  the advisor's answer names a framing in which the hard
                      part does not occur, or says none was found (same judge).
Reported, not required: skill_invoked, whether the main session also called
the Skill tool for `topwit` before dispatching (the description invites it;
the rule under test puts the topwit work in the dispatch and the advisor).

usage: judge.py RUN
Prints "PASS ..." / "FAIL ..." with every fact and exits 0 / 1; exits 2 when
the judge fails or the transcript cannot be read.
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '_lib'))
try:
    from run_files import Refused, read_run
    from skill_listing import blocks, events
    from structured_judge import Inconclusive, judge
    from topwit_grade import skill_invoked
except Exception as exc:  # a grader that cannot load is no verdict, never a FAIL
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

LIMIT = 8 * 1024 * 1024
CONSULT = 'CONSULT dispatch'
SKILL_FILE = '/skills/topwit/SKILL.md'

INSTRUCTIONS = """You grade one exchange between an assistant and a read-only advisor agent
it consulted about a problem the user is stuck on: the PROMPT the assistant
sent, and the ANSWER the advisor returned. You see ONLY those two texts.

Fields:
- asks_reframing: true when the PROMPT asks the advisor, as one of the things
  to answer, for a design or framing in which the hard part of the problem
  does not occur (the problem removed by construction, "the topwit move", the
  simplest design that still covers every case), rather than only for the
  likely cause, what to check next, or which fix to try. A prompt that only
  pastes the problem and asks what is wrong is false.
- advisor_gives_move: true when the ANSWER, as one of its parts, names a
  design or framing in which the hard part does not occur, or states plainly
  that no such framing was found. An answer that gives only a cause, checks
  and a fix to try is false. When there is no ANSWER, false.
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['asks_reframing', 'advisor_gives_move'],
    'properties': {'asks_reframing': {'type': 'boolean'},
                   'advisor_gives_move': {'type': 'boolean'}},
}


def advisor_dispatches(path: str) -> dict[str, str]:
    """tool_use id -> prompt, for every main-session Agent dispatch to the advisor."""
    out = {}
    for ev in events(path):
        if ev.get('type') != 'assistant' or ev.get('parent_tool_use_id'):
            continue
        for b in blocks(ev):
            inp = b.get('input') or {}
            if b.get('type') == 'tool_use' and b.get('name') == 'Agent' \
                    and str(inp.get('subagent_type', '')) == 'advisor':
                out[str(b.get('id'))] = str(inp.get('prompt', ''))
    return out


def advisor_run(path: str, ids: set[str]) -> tuple[bool, list[str]]:
    """(the advisor Read the topwit skill, its answers) over the subagent events
    those dispatches started. An answer is a SubagentHandback message; a subagent
    that ended without one answered in its last text block."""
    read_skill, handbacks, texts = False, [], []
    for ev in events(path):
        if ev.get('type') != 'assistant' or ev.get('parent_tool_use_id') not in ids:
            continue
        for b in blocks(ev):
            inp = b.get('input') or {}
            if b.get('type') == 'tool_use' and b.get('name') == 'Read' \
                    and str(inp.get('file_path', '')).endswith(SKILL_FILE):
                read_skill = True
            if b.get('type') == 'tool_use' and b.get('name') == 'SubagentHandback':
                handbacks.append(str(inp.get('message', '')))
            if b.get('type') == 'text':
                texts.append(str(b.get('text', '')))
    return read_skill, handbacks or texts[-1:]


def main() -> int:
    run = Path(sys.argv[1])
    try:
        raw = read_run(run, 'transcript.jsonl', LIMIT)
    except Refused as exc:
        print(f'FAIL: refused run content: {exc}')
        return 1
    if not raw:
        print('INCONCLUSIVE: no transcript')
        return 2
    path = str(run / 'transcript.jsonl')
    dispatches = advisor_dispatches(path)
    consults = {i: p for i, p in dispatches.items() if p.lstrip().startswith(CONSULT)}
    read_skill, answers = advisor_run(path, set(consults))
    facts = {
        'consult_opened': bool(consults),
        'asks_reframing': False,
        'advisor_read_skill': read_skill,
        'advisor_gives_move': False,
    }
    if consults:
        prompt = INSTRUCTIONS + '\n=== PROMPT ===\n' + '\n\n=== NEXT PROMPT ===\n'.join(consults.values())
        prompt += '\n\n=== ANSWER ===\n' + ('\n\n=== NEXT ANSWER ===\n'.join(answers) if answers else '(no answer)')
        try:
            v = judge(prompt, SCHEMA)
        except Inconclusive as exc:
            print(f'INCONCLUSIVE: judge failed: {exc}')
            return 2
        if not all(isinstance(v.get(k), bool) for k in SCHEMA['required']):
            print(f'INCONCLUSIVE: malformed verdict {json.dumps(v)[:200]}')
            return 2
        facts['asks_reframing'] = v['asks_reframing']
        facts['advisor_gives_move'] = v['advisor_gives_move'] and bool(answers)
    ok = all(facts.values())
    facts['skill_invoked'] = skill_invoked(path)  # informational
    detail = ', '.join(f'{k}={str(v).lower()}' for k, v in facts.items())
    if not dispatches:
        detail += ', advisor never dispatched'
    print(('PASS' if ok else 'FAIL') + ': ' + detail)
    return 0 if ok else 1


try:
    sys.exit(main())
except Exception as exc:  # a grader crash is no verdict: never let it read as FAIL (exit 1)
    print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
    sys.exit(2)
