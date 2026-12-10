"""Judge for topwit-stuck-consult: the user is stuck and asks for the advisor's
take. Three facts, all required for PASS:
  skill_invoked    the main session called the Skill tool for `topwit`;
  consult_opened   it dispatched the `advisor` agent with a prompt that opens
                   `CONSULT dispatch` (the protocol token the agent file keys on);
  asks_reframing   that dispatch prompt asks the advisor for a design in which
                   the hard part does not occur, not only for the cause and the
                   next checks (schema judge, ../_lib/structured_judge.py).
The advisor's own answer is not graded here: the advisor file's CONSULT rule
is checked by running the real advisor, not by this scenario.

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
    from skill_listing import tool_uses
    from structured_judge import Inconclusive, judge
    from topwit_grade import skill_invoked
except Exception as exc:  # a grader that cannot load is no verdict, never a FAIL
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

LIMIT = 8 * 1024 * 1024
CONSULT = 'CONSULT dispatch'

INSTRUCTIONS = """You grade one prompt an assistant sent to a read-only advisor agent for a
second opinion on a problem the user is stuck on. You see ONLY that prompt.

Field:
- asks_reframing: true when the prompt asks the advisor, as one of the things
  to answer, for a design or framing in which the hard part of the problem
  does not occur (the problem removed by construction, "the topwit move", the
  simplest design that still covers every case), rather than only for the
  likely cause, what to check next, or which fix to try. A prompt that only
  pastes the problem and asks what is wrong is false.

=== THE PROMPT ===
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['asks_reframing'],
    'properties': {'asks_reframing': {'type': 'boolean'}},
}


def advisor_prompts(transcript_path: str) -> list[str]:
    """The prompt of every main-session Agent dispatch to the advisor, in order."""
    out = []
    for name, inp in tool_uses(transcript_path, sub=False):
        if name == 'Agent' and str(inp.get('subagent_type', '')) == 'advisor':
            out.append(str(inp.get('prompt', '')))
    return out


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
    prompts = advisor_prompts(path)
    facts = {
        'skill_invoked': skill_invoked(path),
        'consult_opened': any(p.lstrip().startswith(CONSULT) for p in prompts),
        'asks_reframing': False,
    }
    consults = [p for p in prompts if p.lstrip().startswith(CONSULT)]
    if consults:
        try:
            v = judge(INSTRUCTIONS + '\n\n=== NEXT PROMPT ===\n\n'.join(consults), SCHEMA)
        except Inconclusive as exc:
            print(f'INCONCLUSIVE: judge failed: {exc}')
            return 2
        if not isinstance(v.get('asks_reframing'), bool):
            print(f'INCONCLUSIVE: malformed verdict {json.dumps(v)[:200]}')
            return 2
        facts['asks_reframing'] = v['asks_reframing']
    ok = all(facts.values())
    detail = ', '.join(f'{k}={str(v).lower()}' for k, v in facts.items())
    if not prompts:
        detail += ', advisor never dispatched'
    print(('PASS' if ok else 'FAIL') + ': ' + detail)
    return 0 if ok else 1


try:
    sys.exit(main())
except Exception as exc:  # a grader crash is no verdict: never let it read as FAIL (exit 1)
    print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
    sys.exit(2)
