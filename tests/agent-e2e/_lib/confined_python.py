"""Run a Python script the agent wrote inside bubblewrap, never on the grading host.

usage: confined_python.py TREE SCRIPT [ARG...]

check.sh runs on the host, outside the sandbox the agent ran in, so code the
agent wrote must not run there unconfined (CodeRabbit on claude-config #140).
The profile is coderabbit_grade.sandbox_argv's: only the interpreter's runtime
paths read-only, TREE read-only as the working directory, a private /tmp, no
network, a clean environment, user and pid namespaces of its own.

Prints one JSON object on stdout and exits 0:
  {"exit": N, "stdout": "...", "stderr": "..."}   SCRIPT ran and exited N
  {"exit": null, ...}                             TREE is not a directory (a
                                                  link included), SCRIPT is
                                                  missing, or it hung past
                                                  TIMEOUT_S (killed)
Each stream is kept to LIMIT bytes: the script writes it to a file it cannot
grow past LIMIT (RLIMIT_FSIZE), never to a pipe the grader buffers. Each
process in the sandbox maps at most MEMORY_BYTES (RLIMIT_AS); the pid
namespace dies with bwrap at TIMEOUT_S.
Exits 2 with an INCONCLUSIVE line when bwrap is absent or fails before SCRIPT
starts: bwrap's --json-status-fd reports whether its child started at all.
"""
import json
import os
import resource
import shutil
import subprocess
import sys
import tempfile

RUNTIME_PATHS = ("/nix/store", "/usr", "/bin", "/lib", "/lib64", "/etc/ld.so.cache")
TMP_BYTES = 64 * 1024 ** 2
TIMEOUT_S = 60
LIMIT = 64 * 1024
MEMORY_BYTES = 1024 ** 3  # address space, per process


def inconclusive(why):
    print(f"INCONCLUSIVE: {why}")
    sys.exit(2)


def report(code, out, err):
    out.seek(0)
    err.seek(0)
    print(json.dumps({"exit": code, "stdout": out.read(LIMIT).decode("utf-8", "replace"),
                      "stderr": err.read(LIMIT).decode("utf-8", "replace")}))
    return 0


def cap_output():
    """In the child: no file it writes, its stdout and stderr included, grows past
    LIMIT, and no process maps more than MEMORY_BYTES: the run is on the grading host."""
    resource.setrlimit(resource.RLIMIT_FSIZE, (LIMIT, LIMIT))
    resource.setrlimit(resource.RLIMIT_AS, (MEMORY_BYTES, MEMORY_BYTES))


def main(tree, script, *args):
    # The run dir is the agent's to write: bind the workspace itself, through
    # an fd opened without following a link, never wherever a link points.
    try:
        fd = os.open(tree, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        os.lstat(script, dir_fd=fd)
    except OSError as exc:
        print(json.dumps({"exit": None, "stdout": "", "stderr": f"{tree}/{script}: {exc.strerror}"}))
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
             "--ro-bind-fd", str(fd), "/tmp/e2e/tree",
             "--unshare-user", "--unshare-pid", "--unshare-net", "--die-with-parent",
             "--new-session", "--clearenv", "--setenv", "PATH", "/usr/bin:/bin",
             "--chdir", "/tmp/e2e/tree", os.path.realpath(sys.executable), "-B", script, *args]
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        try:
            p = subprocess.run(argv, stdout=out, stderr=err, timeout=TIMEOUT_S,
                               pass_fds=(status_w, fd), preexec_fn=cap_output)
        except subprocess.TimeoutExpired:
            os.close(status_w)
            os.close(status_r)
            err.seek(0)
            err.truncate()
            err.write(f"killed after {TIMEOUT_S}s".encode())
            return report(None, out, err)
        os.close(status_w)
        with os.fdopen(status_r, "rb") as fh:
            status = fh.read().decode("utf-8", "replace")
        # bwrap's own record of whether its child started; never the script's stderr.
        if '"child-pid"' not in status:
            err.seek(0)
            inconclusive("bubblewrap failed before the script started: "
                         + err.read(LIMIT).decode("utf-8", "replace").strip()[-300:])
        return report(p.returncode, out, err)


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    sys.exit(main(*sys.argv[1:]))
