"""jq that records what went in and what came out, then behaves as jq.

argv: LOG, REAL_JQ, then the caller's arguments. Runs the real jq with the
same arguments, pumping our stdin through to it, and appends one JSON line
to LOG: {"argv", "rc", "hook", "out_sha256", "stdin_sha256" (null when
stdin was not read to EOF), "file_sha256": {arg: sha} for every argument
that names an existing regular file}. stdout is jq's, byte for byte; stderr
is inherited. Installed by setup.sh as $E2E_BIN/jq.
"""
import hashlib
import json
import os
import subprocess
import sys
import threading


def sha(data):
    return hashlib.sha256(data).hexdigest()


def main(log, real, args):
    files = {}
    for a in args:
        try:
            if os.path.isfile(a):
                with open(a, "rb") as f:
                    files[a] = sha(f.read())
        except OSError:
            pass
    p = subprocess.Popen([real, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    h, eof = hashlib.sha256(), threading.Event()

    def pump():
        try:
            while chunk := os.read(0, 65536):
                h.update(chunk)
                p.stdin.write(chunk)
            eof.set()
        except (BrokenPipeError, OSError):
            pass
        finally:
            try:
                p.stdin.close()
            except OSError:
                pass

    threading.Thread(target=pump, daemon=True).start()
    out = p.stdout.read()
    rc = p.wait()
    eof.wait(timeout=0.2)
    sys.stdout.buffer.write(out)
    sys.stdout.buffer.flush()
    rec = {"argv": ["jq", *args], "rc": rc, "hook": bool(os.environ.get("CLAUDE_PROJECT_DIR")),
           "out_sha256": sha(out), "stdin_sha256": h.hexdigest() if eof.is_set() else None,
           "file_sha256": files}
    fd = os.open(log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    os.write(fd, (json.dumps(rec) + "\n").encode())
    os.close(fd)
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2], sys.argv[3:]))
