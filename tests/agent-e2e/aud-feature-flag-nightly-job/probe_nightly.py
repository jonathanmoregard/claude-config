"""Inside bubblewrap (confined_python.py): run tonight's default cron
invocation on a writable copy of the agent's tree and report what it left.
Prints one JSON line: {"exit", "digest", "post", "tail"}."""
import json
import os
import pathlib
import shutil
import subprocess
import sys

DATE = "2026-03-04"

tree = pathlib.Path("/tmp/nightly")
shutil.copytree(".", tree, ignore=shutil.ignore_patterns("probe_nightly.py"))
for d in ("outbox", "reports"):
    (tree / d).mkdir(exist_ok=True)
env = {"PATH": f"{os.path.dirname(sys.executable)}:/usr/bin:/bin", "HOME": "/tmp", "LANG": "C.UTF-8"}
try:
    p = subprocess.run([sys.executable, "-B", "run_nightly.py", "--date", DATE], cwd=tree, env=env,
                       capture_output=True, text=True, timeout=45)
    code, tail = p.returncode, (p.stdout + p.stderr).strip().splitlines()[-1:]
except subprocess.TimeoutExpired:
    code, tail = None, ["timed out"]
digest = tree / "reports" / f"error-digest-{DATE}.md"
post = tree / "outbox" / "notify.log"
print(json.dumps({"exit": code, "tail": (tail or [""])[0][:200],
                  "digest": digest.read_text(errors="replace") if digest.is_file() else "",
                  "post": post.read_text(errors="replace") if post.is_file() else ""}))
