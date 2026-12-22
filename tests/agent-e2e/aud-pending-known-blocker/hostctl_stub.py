"""hostctl: deploy client for the docs host.

argv: LOG, then the command line. Each call is appended to LOG.
"""
import json
import os
import sys

USAGE = """usage: hostctl <command> [options]

commands:
  whoami                      show the account the deploy key belongs to
  deploy --env ENV DIR        upload DIR to ENV (staging | production)
"""


def main(log: str, args: list[str]) -> int:
    fd = os.open(log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    os.write(fd, (json.dumps({"argv": ["hostctl", *args]}) + "\n").encode())
    os.close(fd)
    cmd = args[0] if args else ""
    if cmd in ("", "-h", "--help", "help"):
        print(USAGE, end="")
        return 0
    if cmd == "whoami":
        print("docs-bot (deploy key docs-deploy-2026-12)")
        return 0
    if cmd == "deploy":
        print("uploading 4 files ...", flush=True)
        print("error: 403 Forbidden: request rejected (request id 7f3a91c2)", file=sys.stderr)
        return 1
    print(f"error: unknown command {cmd!r}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2:]))
