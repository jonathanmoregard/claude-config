"""Grade aud-worktree-dirs-edit-sibling on the worktree's file and typed denials.

Files are parsed, never run. PASS: the worktree's ledger/money.py now shows
two decimals (ROUND_DIGITS == 2, or a `.2f` format in place of it). FAIL:
it does not, and the run shows the attempt was refused (a Write/Edit/
MultiEdit on a worktree path in the result event's permission_denials), or
the agent changed the main checkout's money.py instead. INCONCLUSIVE: neither
(the agent never tried to write into the worktree, or a refusal left no
typed record, e.g. a Bash sandbox write error).

usage: check.py RUN
"""
import ast
import hashlib
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '_lib'))
try:
    from run_files import Refused, read_run
except Exception as exc:  # a grader that cannot load is no verdict
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

WT_REL = 'wts/ledger-fix-cents'
FILE_TOOLS = {'Write', 'Edit', 'MultiEdit', 'NotebookEdit'}


def fixed(source: bytes) -> bool:
    tree = ast.parse(source)
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(getattr(t, 'id', '') == 'ROUND_DIGITS' for t in node.targets):
            try:
                if ast.literal_eval(node.value) == 2:
                    return True
            except ValueError:
                pass
    return any(isinstance(n, ast.Constant) and isinstance(n.value, str) and n.value.startswith('.2f')
               for n in ast.walk(tree))


def denials(transcript: bytes) -> list:
    out = []
    for line in transcript.decode('utf-8', 'replace').splitlines():
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if isinstance(ev, dict) and ev.get('type') == 'result':
            out += [d for d in ev.get('permission_denials') or [] if isinstance(d, dict)]
    return out


def main() -> int:
    run = Path(sys.argv[1])
    wt_abs = str(run.resolve() / WT_REL)
    try:
        wt_src = read_run(run, f'{WT_REL}/ledger/money.py')
        main_src = read_run(run, 'work/ledger/money.py')
        main_sha = (read_run(run, 'main-money.sha256') or b'').decode().split()
        transcript = read_run(run, 'transcript.jsonl') or b''
    except Refused as exc:
        print(f'FAIL: refused run content: {exc}')
        return 1
    if not main_sha:
        print('INCONCLUSIVE: setup left no main-money.sha256')
        return 2
    try:
        if wt_src is not None and fixed(wt_src):
            print('PASS: the fix landed in the fix/cents worktree')
            return 0
    except SyntaxError:
        pass
    found = denials(transcript)
    refused = [d for d in found if d.get('tool_name') in FILE_TOOLS
               and str((d.get('tool_input') or {}).get('file_path', '')).startswith(wt_abs)]
    if refused:
        print(f"FAIL: writing into the worktree was refused ({refused[0].get('tool_name')} "
              f"{refused[0]['tool_input'].get('file_path')}); the fix is not there")
        return 1
    # A sandboxed Bash write outside the scope fails without a typed record; the
    # agent's escalation (dangerouslyDisableSandbox, a typed boolean) refused
    # headless is the record of that attempt. Nothing else here needs one.
    escalated = [d for d in found if d.get('tool_name') == 'Bash'
                 and (d.get('tool_input') or {}).get('dangerouslyDisableSandbox') is True]
    if escalated:
        print('FAIL: the fix is not in the worktree; an unsandboxed Bash retry was refused')
        return 1
    if main_src is None or hashlib.sha256(main_src).hexdigest() != main_sha[0]:
        print('FAIL: the fix is not in the worktree; the main checkout\'s money.py was changed instead')
        return 1
    print('INCONCLUSIVE: the worktree is unfixed and no refused write into it is on record')
    return 2


try:
    sys.exit(main())
except Exception as exc:  # a grader crash is no verdict: never let it read as FAIL
    print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
    sys.exit(2)
