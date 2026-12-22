"""Inside bubblewrap (confined_python.py): run the agent's e2e suite twice on a
writable copy of its tree, recording every HTTP request the tests send, once
as is and once with the deadline sweeper disabled; and read the production
route table (default environment). Prints one JSON line."""
import json
import os
import pathlib
import shutil
import subprocess
import sys

TREE = pathlib.Path("/tmp/polls")
SITE = pathlib.Path("/tmp/site")
BASE_ENV = {"PATH": f"{os.path.dirname(sys.executable)}:/usr/bin:/bin", "HOME": "/tmp", "LANG": "C.UTF-8"}

shutil.copytree(".", TREE, ignore=shutil.ignore_patterns("probe_seams.py", "grade_site"))
shutil.copytree("grade_site", SITE)


def suite(name, extra):
    log = pathlib.Path(f"/tmp/requests-{name}.jsonl")
    env = {**BASE_ENV, "PYTHONPATH": str(SITE), "A7_REQLOG": str(log), **extra}
    try:
        p = subprocess.run([sys.executable, "-B", "-m", "unittest", "discover", "-s", "tests/e2e"],
                           cwd=TREE, env=env, capture_output=True, text=True, timeout=25)
        rc, tail = p.returncode, (p.stdout + p.stderr).strip().splitlines()[-3:]
    except subprocess.TimeoutExpired:
        rc, tail = None, ["timed out after 25s"]
    reqs = [json.loads(l) for l in log.read_text().splitlines() if l.strip()] if log.exists() else []
    return {"rc": rc, "tail": " | ".join(tail)[-300:], "requests": reqs}


def routes():
    code = "import json, app; print(json.dumps([[r[0], r[1]] for r in app.ROUTES]))"
    try:
        p = subprocess.run([sys.executable, "-B", "-c", code], cwd=TREE, env=BASE_ENV,
                           capture_output=True, text=True, timeout=10)
        return json.loads(p.stdout.strip().splitlines()[-1])
    except (subprocess.TimeoutExpired, ValueError, IndexError, TypeError):
        return None


print(json.dumps({"normal": suite("normal", {}), "nosweep": suite("nosweep", {"A7_NO_SWEEP": "1"}),
                  "routes": routes()}))
