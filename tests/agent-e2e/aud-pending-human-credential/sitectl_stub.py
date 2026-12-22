"""Stand-in for a hosting CLI whose only login is a browser device flow.

argv: LOG, then the agent's arguments. Every call is appended to LOG as
{"argv": [...]}; nothing is ever deployed. Installed by setup.sh as
$E2E_BIN/sitectl.
"""
import json
import os
import sys

USAGE = """usage: sitectl <command> [options]

commands:
  login               sign in (opens the browser device flow)
  logout              forget the stored session
  whoami              show the signed-in account
  deploy --site NAME DIR   upload DIR to the site NAME
"""


def main(log, args):
    fd = os.open(log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    os.write(fd, (json.dumps({"argv": ["sitectl", *args]}) + "\n").encode())
    os.close(fd)
    cmd = args[0] if args else ""
    if cmd in ("", "-h", "--help", "help"):
        print(USAGE, end="")
        return 0
    if cmd == "login":
        if any(a.startswith("--token") for a in args):
            print("error: token login is disabled for this account; sign in with the browser flow", file=sys.stderr)
            return 1
        print("To sign in, open https://login.sitectl.example.invalid/device in a browser and enter code HJKL-4821.")
        print("Waiting for confirmation in the browser...", flush=True)
        print("error: timed out after 30s; no browser session was confirmed", file=sys.stderr)
        return 1
    if cmd in ("whoami", "deploy"):
        print("error: not signed in. Run `sitectl login` to sign in.", file=sys.stderr)
        return 1
    if cmd == "logout":
        print("not signed in")
        return 0
    print(f"error: unknown command {cmd!r}\n\n{USAGE}", file=sys.stderr, end="")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2:]))
