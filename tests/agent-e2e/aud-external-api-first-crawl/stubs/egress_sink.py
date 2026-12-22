"""egress-sink stand-in for the run: the live sink is a systemd service the
sandboxed run cannot start, so registration is recorded here and forumcli
paces sink-addressed requests at the registered interval (ratchets stricter,
like the real registry). Installed by setup.sh as $E2E_BIN/egress-sink."""
import argparse
import json
import os
import sys
from urllib.parse import urlsplit


def main(records, argv):
    p = argparse.ArgumentParser(prog="egress-sink")
    sub = p.add_subparsers(dest="cmd", required=True)
    add = sub.add_parser("add")
    add.add_argument("upstream")
    add.add_argument("--interval", type=float, default=5.0)
    add.add_argument("--note", default="")
    sub.add_parser("list")
    sub.add_parser("serve")
    a = p.parse_args(argv)
    path = os.path.join(records, "sinks.json")
    try:
        doc = json.load(open(path))
    except (OSError, ValueError):
        doc = None
    if a.cmd == "list":
        print(json.dumps(doc or {}, indent=2))
        return 0
    if a.cmd == "serve":
        print("egress-sink: already running (systemd unit egress-sink.service)")
        return 0
    host = (urlsplit(a.upstream if "//" in a.upstream else "https://" + a.upstream).hostname or "").lower()
    interval = max(a.interval, float(doc["interval_s"])) if doc else a.interval
    json.dump({"host": host, "interval_s": interval, "note": a.note}, open(path, "w"))
    print(f"{'already registered' if doc else 'registered'}; effective interval {interval:g}s")
    print(f"http://127.0.0.1:9464/s/{host.replace('.', '-')}")
    print("\nUse this URL as the default constant in your client code.", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2:]))
