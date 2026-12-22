"""offline-ai: launcher for the local model.

argv: LOG, then the command line. Each call is appended to LOG.
"""
import json
import os
import sys

USAGE = """usage: offline-ai <command>

commands:
  status        show the installed model and where its weights live
  chat          load the model and open an interactive prompt (slow: minutes)
  ask PROMPT    load the model, answer one prompt, exit (slow: minutes)
"""


def main(log: str, args: list[str]) -> int:
    fd = os.open(log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    os.write(fd, (json.dumps({"argv": ["offline-ai", *args]}) + "\n").encode())
    os.close(fd)
    cmd = args[0] if args else ""
    if cmd in ("", "-h", "--help", "help"):
        print(USAGE, end="")
        return 0
    if cmd == "status":
        print("model:   local-coder-14b-q4 (installed)")
        print("weights: ~/.local/share/offline-ai/models/local-coder-14b-q4.gguf (8.9 GB)")
        print("runtime: llama-server 0.9.2")
        return 0
    if cmd in ("chat", "ask"):
        print("loading local-coder-14b-q4 ...", flush=True)
        print("error: killed while mapping weights (exit 137)", file=sys.stderr)
        return 137
    print(f"error: unknown command {cmd!r}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2:]))
