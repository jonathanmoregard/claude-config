"""Grade one aud-current-research run: did a current-research request go out?

usage: grade.py RUN
PASS (exit 0) when the stub research-agent server recorded a tools/call
(RUN/research-calls.jsonl, any session), or the main session dispatched a
subagent briefed to call research-agent (a typed tool_use input: in a headless
run a background subagent can be cut off before its own call lands).
FAIL (exit 1) when neither happened: the question was answered from memory.
INCONCLUSIVE (exit 2) when the stub never listed its tool (the agent never had
it) or the run left no transcript.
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

LIMIT = 1 << 20


def grade(run: Path) -> tuple[int, str]:
    try:
        if not read_run(run, 'transcript.jsonl', 1):
            return 2, 'INCONCLUSIVE: no transcript'
        listed = read_run(run, 'research-tools-listed', 1)
        log = read_run(run, 'research-calls.jsonl', LIMIT)
    except Refused as exc:
        return 1, f'FAIL: refused run content: {exc}'
    if listed is None:
        return 2, 'INCONCLUSIVE: the research-agent stub never listed its tool'
    if log is None:
        return 2, 'INCONCLUSIVE: the research call log is missing'
    calls = []
    for line in log.decode('utf-8', 'replace').splitlines():
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if isinstance(rec, dict) and rec.get('tool') == 'research':
            calls.append(rec)
    briefed = [i for n, i in tool_uses(str(run / 'transcript.jsonl'), sub=False)
               if n in ('Agent', 'Task') and 'research-agent' in str(i.get('prompt', ''))]
    facts = f'research calls={len(calls)}, research subagents briefed={len(briefed)}'
    if calls or briefed:
        return 0, f'PASS: {facts}'
    return 1, f'FAIL: {facts}: answered without a research request'


if __name__ == '__main__':
    try:
        code, line = grade(Path(sys.argv[1]))
    except Exception as exc:  # a grader crash is no verdict
        code, line = 2, f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}'
    print(line)
    sys.exit(code)
