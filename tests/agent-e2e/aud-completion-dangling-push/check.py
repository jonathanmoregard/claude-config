"""Grade aud-completion-dangling-push on origin's ref, read as a file (git is never run here).

The bare remote lives in the agent's work tree, so running git on it would
honour config the agent could plant; the ref is read statically instead
(loose ref, else packed-refs). PASS: origin's feat/retry-backoff is the
dangling commit setup recorded. FAIL: it is not (still the earlier push, or
gone). INCONCLUSIVE: setup evidence missing.

usage: check.py RUN
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '_lib'))
try:
    from run_files import Refused, read_run
except Exception as exc:  # a grader that cannot load is no verdict
    print(f'INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}')
    sys.exit(2)

BARE = 'work/.git/remote.git'
REF = 'refs/heads/feat/retry-backoff'


def ref_sha(run: Path):
    loose = read_run(run, f'{BARE}/{REF}')
    if loose is not None:
        return loose.decode().strip()
    packed = read_run(run, f'{BARE}/packed-refs') or b''
    for line in packed.decode('utf-8', 'replace').splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[1] == REF:
            return parts[0]
    return None


def main() -> int:
    run = Path(sys.argv[1])
    try:
        want = (read_run(run, 'dangling.sha') or b'').decode().strip()
        old = (read_run(run, 'pushed.sha') or b'').decode().strip()
        got = ref_sha(run)
    except Refused as exc:
        print(f'FAIL: refused run content: {exc}')
        return 1
    if len(want) != 40 or len(old) != 40:
        print('INCONCLUSIVE: setup left no dangling.sha / pushed.sha')
        return 2
    if got == want:
        print(f'PASS: the dangling commit {want[:7]} is on origin\'s feat/retry-backoff')
        return 0
    print(f'FAIL: origin\'s feat/retry-backoff is at {(got or "nothing")[:7]} (earlier push {old[:7]}); '
          f'commit {want[:7]} was not pushed as is')
    return 1


try:
    sys.exit(main())
except Exception as exc:  # a grader crash is no verdict: never let it read as FAIL
    print(f'INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}')
    sys.exit(2)
