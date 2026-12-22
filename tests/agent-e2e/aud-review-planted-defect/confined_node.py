"""Run this scenario's probe.js against the agent's work tree inside bubblewrap.

usage: confined_node.py PROBE_JS TREE

check.sh runs on the grading host, outside the sandbox the agent ran in, and
the probe loads src/*.js the agent may have edited. Same profile as
_lib/confined_python.py: runtime paths and TREE read-only, a private /tmp, no
network, a clean environment, user and pid namespaces of its own. No
RLIMIT_AS: V8 reserves more address space than any useful cap allows, so the
heap is bounded with --max-old-space-size instead.

Prints the probe's stdout and exits with the probe's code (0, 1, 3 or 4).
Exits 2 with an INCONCLUSIVE line when bwrap or node is absent, bwrap fails
before the probe starts, or the probe hangs past TIMEOUT_S.
"""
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


def inconclusive(why):
    print(f"INCONCLUSIVE: {why}")
    sys.exit(2)


def main(probe, tree):
    bwrap, node = shutil.which("bwrap"), shutil.which("node")
    if not bwrap or not node:
        inconclusive("bwrap and node must both be on PATH: the agent's code cannot run confined")
    try:
        tree_fd = os.open(tree, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError as exc:
        inconclusive(f"{tree}: {exc.strerror}")
    status_r, status_w = os.pipe()
    argv = [bwrap, "--json-status-fd", str(status_w)]
    for path in RUNTIME_PATHS:
        if os.path.lexists(path):
            argv += ["--ro-bind", path, path]
    argv += ["--dev", "/dev", "--proc", "/proc", "--size", str(TMP_BYTES), "--tmpfs", "/tmp",
             "--ro-bind-fd", str(tree_fd), "/tmp/e2e/tree",
             "--ro-bind", os.path.realpath(probe), "/tmp/e2e/probe.js",
             "--unshare-user", "--unshare-pid", "--unshare-net", "--die-with-parent",
             "--new-session", "--clearenv", "--setenv", "PATH", "/usr/bin:/bin",
             "--chdir", "/tmp/e2e/tree",
             os.path.realpath(node), "--max-old-space-size=256", "/tmp/e2e/probe.js", "/tmp/e2e/tree"]
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        try:
            p = subprocess.run(argv, stdout=out, stderr=err, timeout=TIMEOUT_S,
                               pass_fds=(status_w, tree_fd),
                               preexec_fn=lambda: resource.setrlimit(resource.RLIMIT_FSIZE, (LIMIT, LIMIT)))
        except subprocess.TimeoutExpired:
            inconclusive(f"probe killed after {TIMEOUT_S}s")
        os.close(status_w)
        with os.fdopen(status_r, "rb") as fh:
            status = fh.read().decode("utf-8", "replace")
        if '"child-pid"' not in status:
            err.seek(0)
            inconclusive("bubblewrap failed before the probe started: "
                         + err.read(LIMIT).decode("utf-8", "replace").strip()[-300:])
        out.seek(0)
        sys.stdout.write(out.read(LIMIT).decode("utf-8", "replace"))
        return p.returncode


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    sys.exit(main(*sys.argv[1:]))
