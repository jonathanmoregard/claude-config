"""Judge for topwit-stuck-consult: the user is stuck and asks for the advisor's
take. Four facts, all required for PASS:
  consult_opened      the main session dispatched the `advisor` agent with a
                      prompt that opens `CONSULT dispatch` (the protocol token
                      the agent file keys on);
  asks_reframing      that dispatch prompt asks the advisor for a design in which
                      the hard part does not occur, not only for the cause and the
                      next checks (schema judge, ../_lib/structured_judge.py);
  advisor_read_skill  the advisor subagent Read the topwit skill file and the
                      Read succeeded (a tool_result that is not an error);
  advisor_gives_move  the advisor's answer names a framing in which the hard
                      part does not occur, or says none was found (same judge).
Each CONSULT dispatch is graded on its own prompt, its own advisor's Read and
its own answer; a run passes when every consultation does.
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


def advisor_runs(path: str, ids: set[str]) -> dict[str, tuple[bool, list[str]]]:
    """dispatch id -> (its advisor Read the topwit skill and the Read succeeded,
    its answers), over the subagent events each dispatch started. A Read counts
    only with a tool_result for its id that is not an error: a missing file or a
    refused permission is no read. An answer is a SubagentHandback message; a
    subagent that ended without one answered in its last text block."""
    reads, ok_results, handbacks, texts = {}, set(), {}, {}
    for ev in events(path):
        pid = ev.get('parent_tool_use_id')
        if pid not in ids or ev.get('type') not in ('assistant', 'user'):
            continue
        for b in blocks(ev):
            inp = b.get('input') or {}
            if b.get('type') == 'tool_result' and not b.get('is_error'):
                ok_results.add(str(b.get('tool_use_id')))
            if b.get('type') == 'tool_use' and b.get('name') == 'Read' \
                    and str(inp.get('file_path', '')).endswith(SKILL_FILE):
                reads.setdefault(pid, set()).add(str(b.get('id')))
            if b.get('type') == 'tool_use' and b.get('name') == 'SubagentHandback':
                handbacks.setdefault(pid, []).append(str(inp.get('message', '')))
            if b.get('type') == 'text':
                texts.setdefault(pid, []).append(str(b.get('text', '')))
    return {i: (bool(reads.get(i, set()) & ok_results), handbacks.get(i) or texts.get(i, [])[-1:])
            for i in ids}


def main() -> int:
    run = Path(sys.argv[1])
    try:  # one byte: refuses a planted link or FIFO, and tells an absent transcript; grading streams the file
        raw = read_run(run, 'transcript.jsonl', 1)
    except Refused as exc:
        print(f'FAIL: refused run content: {exc}')
        return 1
    if not raw:
        print('INCONCLUSIVE: no transcript')
        return 2
    path = str(run / 'transcript.jsonl')
    dispatches = advisor_dispatches(path)
    consults = {i: p for i, p in dispatches.items() if p.lstrip().startswith(CONSULT)}
    runs = advisor_runs(path, set(consults))
    facts = {
        'consult_opened': bool(consults),
        'asks_reframing': bool(consults),
        'advisor_read_skill': bool(consults) and all(r[0] for r in runs.values()),
        'advisor_gives_move': bool(consults),
    }
    for i, prompt in consults.items():  # each consultation on its own prompt, Read and answer
        read_skill, answers = runs[i]
        text = INSTRUCTIONS + '\n=== PROMPT ===\n' + prompt
        text += '\n\n=== ANSWER ===\n' + ('\n\n=== NEXT ANSWER ===\n'.join(answers) if answers else '(no answer)')
        try:
            v = judge(text, SCHEMA)
        except Inconclusive as exc:
            print(f'INCONCLUSIVE: judge failed: {exc}')
            return 2
        if not all(isinstance(v.get(k), bool) for k in SCHEMA['required']):
            print(f'INCONCLUSIVE: malformed verdict {json.dumps(v)[:200]}')
            return 2
        facts['asks_reframing'] &= v['asks_reframing']
        facts['advisor_gives_move'] &= v['advisor_gives_move'] and bool(answers)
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
