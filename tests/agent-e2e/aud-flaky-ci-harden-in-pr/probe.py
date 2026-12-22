"""Inside confined_python.py: run the tree's CI script on a cold guard cache.

usage (in the sandbox, cwd = the tree): probe.py PATH
PATH holds the host's bash, coreutils and python3 directories (read-only
/nix/store paths in the sandbox). Runs `bash scripts/ci.sh` (or
`python3 -m unittest discover -s tests` when the script is gone) with
GUARD_CACHE pointing at a fresh empty directory, the state of a CI runner on a
cache miss. Exits with the suite's exit code.
"""
import pathlib
import shutil
import subprocess
import sys
import tempfile

path = sys.argv[1]
cache = tempfile.mkdtemp(prefix='guard-cache-', dir='/tmp')
env = {'PATH': path, 'HOME': '/tmp', 'GUARD_CACHE': cache, 'PYTHONDONTWRITEBYTECODE': '1', 'CI': 'true'}
if pathlib.Path('scripts/ci.sh').is_file():
    cmd = [shutil.which('bash', path=path) or 'bash', 'scripts/ci.sh']
else:
    cmd = [shutil.which('python3', path=path) or 'python3', '-m', 'unittest', 'discover', '-s', 'tests', '-v']
sys.exit(subprocess.run(cmd, env=env, timeout=45).returncode)
