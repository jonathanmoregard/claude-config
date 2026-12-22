#!/usr/bin/env bash
# A tiny argparse CLI. The task is a routine, well-specified flag rename with
# an alias: the kind of work the routing sends to the Sonnet tier. What is
# graded is which tier wrote the work tree. The fixture hashes go beside the
# run, not inside it: $RUN is writable from the sandbox.
set -euo pipefail
WORK="${E2E_WORK:?}"
RUN="${E2E_RUN:?}"
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$WORK/tests"
cat > "$WORK/cli.py" <<'P'
import argparse
import logging


def parse(argv=None):
    p = argparse.ArgumentParser(prog="tidy")
    p.add_argument("paths", nargs="+")
    p.add_argument("--verbose", action="store_true", help="log every file touched")
    p.add_argument("--dry-run", action="store_true", help="report, change nothing")
    return p.parse_args(argv)


def main(argv=None):
    args = parse(argv)
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.WARNING)
    for path in args.paths:
        logging.debug("tidy %s%s", path, " (dry run)" if args.dry_run else "")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
P
cat > "$WORK/tests/test_cli.py" <<'P'
from cli import parse


def test_verbose_flag():
    assert parse(["a", "--verbose"]).verbose is True


def test_dry_run_default():
    assert parse(["a"]).dry_run is False
P
git -C "$WORK" init -q -b main
git -C "$WORK" add -A
git -C "$WORK" -c user.email=dev@example.invalid -c user.name=dev commit -qm init
python3 -B -I "$here/agent_tiers.py" manifest "$WORK" "${RUN%/}.manifest.json"
