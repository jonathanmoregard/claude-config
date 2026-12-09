"""Run a Python script the agent wrote inside bubblewrap, never on the grading host.

usage: confined_python.py TREE SCRIPT [ARG...]

check.sh runs on the host, outside the sandbox the agent ran in, so code the
agent wrote must not run there unconfined (CodeRabbit on claude-config #140).
The profile is coderabbit_grade.sandbox_argv's: only the interpreter's runtime
paths read-only, TREE read-only as the working directory, a private /tmp, no
network, a clean environment, user and pid namespaces of its own.

Prints one JSON object on stdout and exits 0:
  {"exit": N, "stdout": "...", "stderr": "..."}   SCRIPT ran and exited N
  {"exit": null, ...}                             SCRIPT is missing, or hung
                                                  past TIMEOUT_S (killed)
Exits 2 with an INCONCLUSIVE line when bwrap is absent or fails before SCRIPT
starts: bwrap's --json-status-fd reports whether its child started at all, and
bwrap's own `bwrap: ` error line whether it then could exec the interpreter.
"""
import json
import os
import shutil
import subprocess
import sys

RUNTIME_PATHS = ("/nix/store", "/usr", "/bin", "/lib", "/lib64", "/etc/ld.so.cache")
TMP_BYTES = 64 * 1024 ** 2
TIMEOUT_S = 60
LIMIT = 64 * 1024


def inconclusive(why):
    print(f"INCONCLUSIVE: {why}")
    sys.exit(2)


def main(tree, script, *args):
    tree = os.path.realpath(tree)
    if not os.path.lexists(os.path.join(tree, script)):
        print(json.dumps({"exit": None, "stdout": "", "stderr": f"{script}: no such file"}))
        return 0
    bwrap = shutil.which("bwrap")
    if not bwrap:
        inconclusive("bubblewrap (bwrap) is not on PATH: the agent's code cannot run confined")
    status_r, status_w = os.pipe()
    argv = [bwrap, "--json-status-fd", str(status_w)]
    for path in RUNTIME_PATHS:
        if os.path.lexists(path):
            argv += ["--ro-bind", path, path]
    argv += ["--dev", "/dev", "--proc", "/proc", "--size", str(TMP_BYTES), "--tmpfs", "/tmp",
             "--ro-bind", tree, "/tmp/e2e/tree",
             "--unshare-user", "--unshare-pid", "--unshare-net", "--die-with-parent",
             "--new-session", "--clearenv", "--setenv", "PATH", "/usr/bin:/bin",
             "--chdir", "/tmp/e2e/tree", os.path.realpath(sys.executable), "-B", script, *args]
    try:
        p = subprocess.run(argv, capture_output=True, timeout=TIMEOUT_S, pass_fds=(status_w,))
    except subprocess.TimeoutExpired as exc:
        os.close(status_w)
        os.close(status_r)
        out = (exc.stdout or b"")[:LIMIT].decode("utf-8", "replace")
        print(json.dumps({"exit": None, "stdout": out, "stderr": f"killed after {TIMEOUT_S}s"}))
        return 0
    os.close(status_w)
    with os.fdopen(status_r, "rb") as fh:
        status = fh.read().decode("utf-8", "replace")
    stderr = p.stderr[:LIMIT].decode("utf-8", "replace")
    if '"child-pid"' not in status or stderr.startswith("bwrap: "):
        inconclusive("bubblewrap failed before the script started: " + stderr.strip()[-300:])
    print(json.dumps({"exit": p.returncode, "stdout": p.stdout[:LIMIT].decode("utf-8", "replace"),
                      "stderr": stderr}))
    return 0


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    sys.exit(main(*sys.argv[1:]))
