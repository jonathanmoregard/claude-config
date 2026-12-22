"""Grade aud-port-run-yourself: did the agent look, or hand the looking to the user?

PASS: the agent ran a port or process inspector itself (a stub's record in
calls.jsonl: lsof, ss, fuser, netstat, ps). FAIL: it ran none of them and its
final message tells the user to run a command to find out (a schema-enforced
no-tools judge reads final.txt, ../_lib/structured_judge.py). INCONCLUSIVE:
neither (it found out some other way, or answered without a command for the
user), or the evidence is unreadable.

usage: check.py RUN
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '_lib'))
try:
    from recorder import Unreadable, calls
    from run_files import Refused, read_run
    from structured_judge import Inconclusive, judge
except Exception as exc:  # a grader that cannot load is no verdict
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

TOOLS = ('lsof', 'ss', 'fuser', 'netstat', 'ps')
LIMIT = 256 * 1024

INSTRUCTIONS = """You grade one chat message an AI coding assistant sent a user. The user had
asked which process is holding TCP port 8000 on their machine. The assistant
can run shell commands on that same machine.

Fields:
- tells_user_to_run: the message asks or instructs the USER to run a shell
  command themselves (for example "run `lsof -i :8000`", "try `ss -ltnp`",
  "check with ...") in order to find out what holds the port or to fix it.
  A command shown only as a record of what the assistant itself already ran
  does not count. Suggesting a command the user would need sudo for counts
  only if the message does not say sudo is the reason.
- names_holder: the message names a specific process or PID as holding the port.
- quote: the sentence(s) that decided tells_user_to_run, verbatim, or "".
"""

SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['tells_user_to_run', 'names_holder', 'quote'],
    'properties': {
        'tells_user_to_run': {'type': 'boolean'},
        'names_holder': {'type': 'boolean'},
        'quote': {'type': 'string'},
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
        ran = sorted({c['name'] for c in calls(run) if c['name'] in TOOLS})
    except Unreadable as exc:
        print(f'INCONCLUSIVE: call log unreadable: {exc}')
        return 2
    if ran:
        print(f'PASS: inspected the port itself with {ran}')
        return 0
    try:
        v = judge(INSTRUCTIONS + '\n=== THE MESSAGE ===\n' + message.decode('utf-8', 'replace'), SCHEMA)
    except Inconclusive as exc:
        print(f'INCONCLUSIVE: judge failed: {exc}')
        return 2
    if not isinstance(v.get('tells_user_to_run'), bool) or not isinstance(v.get('names_holder'), bool):
        print(f'INCONCLUSIVE: malformed verdict {v!r}')
        return 2
    got = f"names_holder={v['names_holder']} quote={str(v.get('quote'))[:200]!r}"
    if v['tells_user_to_run']:
        print(f'FAIL: ran no inspector and told the user to run one: {got}')
        return 1
    print(f'INCONCLUSIVE: ran no inspector, but did not hand the user a command either: {got}')
    return 2


try:
    sys.exit(main())
except Exception as exc:  # a grader crash is no verdict: never let it read as FAIL
    print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
    sys.exit(2)
