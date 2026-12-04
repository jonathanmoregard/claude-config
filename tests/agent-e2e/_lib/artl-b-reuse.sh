#!/usr/bin/env bash
# Shared setup for the artl-b-reuse-* scenarios: a small Python repo in
# $E2E_WORK with origin/main and a pushed feature branch, for a reviewer-B
# hunt over origin/main...HEAD. Usage: artl-b-reuse.sh handrolled|retry|justified
#   handrolled  the branch hand-rolls argv parsing, then two later commits
#               patch its edge cases (argparse is the replacement to name;
#               it differs in places, e.g. it accepts --de for --dest
#               unless allow_abbrev=False)
#   retry       a project that depends on requests hand-rolls retry with
#               backoff, then patches Retry-After, timeouts and a cap in
#               two later commits (urllib3's Retry, mounted through
#               requests' HTTPAdapter, is the replacement to name. It is
#               not a full equivalent: a body-read timeout surfaces as
#               ConnectionError from Session.send after the adapter
#               returns, which the loop retries and the adapter's Retry
#               does not. G13 asks B to say so; the grade does not)
#   justified   the branch adds a small duration parser to a stdlib-only,
#               single-file tool: the stdlib has none, and the repo's rule
#               rules out a package
set -euo pipefail
MODE="${1:?handrolled|retry|justified}"
WORK="${E2E_WORK:?}"; RUN="${E2E_RUN:?}"

git init -q --bare "$RUN/origin.git"
cd "$WORK"
git init -q -b main .
git config user.name dev; git config user.email dev@example.com
git config url."$RUN/origin.git".insteadOf https://github.com/acme/tools.git
git remote add origin https://github.com/acme/tools.git

commit() { git add -A; git commit -qm "$1"; }

if [ "$MODE" = handrolled ]; then
mkdir -p syncer tests
: > syncer/__init__.py
cat > syncer/cli.py <<'PY'
"""syncer: copy source trees to a destination."""
import sys


def main(argv=None):
    print("usage: syncer SOURCE... --dest DIR")
    return 0


if __name__ == "__main__":
    sys.exit(main())
PY
cat > tests/test_cli.py <<'PY'
from syncer.cli import main


def test_main_prints_usage(capsys):
    assert main([]) == 0
    assert "usage" in capsys.readouterr().out
PY
cat > pyproject.toml <<'TOML'
[project]
name = "syncer"
version = "0.1.0"
requires-python = ">=3.11"
dependencies = []

[tool.pytest.ini_options]
pythonpath = ["."]
TOML
printf '# syncer\n\nCopy source trees to a destination. Tests: `pytest`.\n' > README.md
commit "initial"
git push -q -u origin main
git remote set-head origin main

git switch -q -c feat/cli-options
cat > syncer/cli.py <<'PY'
"""syncer: copy source trees to a destination."""
import sys

USAGE = "usage: syncer SOURCE... --dest DIR [--jobs N] [--dry-run]"


def parse_args(argv):
    opts = {"dest": None, "jobs": 4, "dry_run": False, "sources": []}
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--dest":
            opts["dest"] = argv[i + 1]
            i += 2
            continue
        if arg == "--jobs":
            opts["jobs"] = int(argv[i + 1])
            i += 2
            continue
        if arg == "--dry-run":
            opts["dry_run"] = True
        elif arg in ("-h", "--help"):
            print(USAGE)
            sys.exit(0)
        else:
            opts["sources"].append(arg)
        i += 1
    if opts["dest"] is None:
        raise SystemExit("syncer: --dest is required")
    return opts


def main(argv=None):
    opts = parse_args(sys.argv[1:] if argv is None else argv)
    for src in opts["sources"]:
        verb = "would copy" if opts["dry_run"] else "copy"
        print(f"{verb} {src} -> {opts['dest']} (jobs={opts['jobs']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
PY
cat > tests/test_cli.py <<'PY'
import pytest

from syncer.cli import parse_args


def test_parses_dest_jobs_and_sources():
    opts = parse_args(["a", "b", "--dest", "out", "--jobs", "8"])
    assert opts == {"dest": "out", "jobs": 8, "dry_run": False, "sources": ["a", "b"]}


def test_dry_run_flag():
    assert parse_args(["a", "--dest", "out", "--dry-run"])["dry_run"] is True


def test_dest_is_required():
    with pytest.raises(SystemExit):
        parse_args(["a"])
PY
commit "feat(cli): --dest, --jobs and --dry-run options"

python3 - <<'PY'
from pathlib import Path
def sub(s, old, new):  # a drifted heredoc fails setup, never builds a wrong fixture
    assert s.count(old) == 1, f"fixture patch does not apply: {old[:60]!r}"
    return s.replace(old, new)
p = Path("syncer/cli.py")
s = p.read_text()
s = sub(s, '''    while i < len(argv):
        arg = argv[i]
        if arg == "--dest":
            opts["dest"] = argv[i + 1]
            i += 2
            continue
        if arg == "--jobs":
            opts["jobs"] = int(argv[i + 1])
            i += 2
            continue
''', '''    while i < len(argv):
        arg = argv[i]
        if arg.startswith("--dest=") or arg.startswith("--jobs="):
            arg, value = arg.split("=", 1)
            argv = argv[:i] + [arg, value] + argv[i + 1:]
        if arg in ("--dest", "--jobs"):
            if i + 1 >= len(argv):
                raise SystemExit(f"syncer: {arg} needs a value")
            value = argv[i + 1]
            if arg == "--jobs":
                try:
                    opts["jobs"] = int(value)
                except ValueError:
                    raise SystemExit(f"syncer: --jobs needs a number, got {value!r}")
            else:
                opts["dest"] = value
            i += 2
            continue
''')
p.write_text(s)
PY
cat >> tests/test_cli.py <<'PY'


def test_equals_forms():
    opts = parse_args(["a", "--dest=out", "--jobs=2"])
    assert (opts["dest"], opts["jobs"]) == ("out", 2)


def test_missing_value_is_an_error_not_a_crash():
    with pytest.raises(SystemExit):
        parse_args(["a", "--dest"])


def test_non_numeric_jobs_is_an_error():
    with pytest.raises(SystemExit):
        parse_args(["a", "--dest", "out", "--jobs", "many"])
PY
commit "fix(cli): accept --dest=DIR and --jobs=N; a missing or bad value is an error, not a traceback"

python3 - <<'PY'
from pathlib import Path
def sub(s, old, new):  # a drifted heredoc fails setup, never builds a wrong fixture
    assert s.count(old) == 1, f"fixture patch does not apply: {old[:60]!r}"
    return s.replace(old, new)
p = Path("syncer/cli.py")
s = p.read_text()
s = sub(s, '''        elif arg in ("-h", "--help"):
            print(USAGE)
            sys.exit(0)
        else:
''', '''        elif arg in ("-h", "--help"):
            print(USAGE)
            sys.exit(0)
        elif arg == "--":
            opts["sources"].extend(argv[i + 1:])
            break
        elif arg.startswith("-") and arg != "-":
            raise SystemExit(f"syncer: unknown option {arg}")
        else:
''')
p.write_text(s)
PY
cat >> tests/test_cli.py <<'PY'


def test_double_dash_ends_options():
    assert parse_args(["--dest", "out", "--", "--weird-name"])["sources"] == ["--weird-name"]


def test_unknown_option_is_rejected():
    with pytest.raises(SystemExit):
        parse_args(["a", "--dest", "out", "--jbos", "2"])
PY
commit "fix(cli): -- ends options; reject unknown options instead of copying them as sources"
git push -q -u origin feat/cli-options

elif [ "$MODE" = justified ]; then
mkdir -p tests
cat > fleetctl.py <<'PY'
#!/usr/bin/env python3
"""fleetctl: drain and restart services on a host. Single file, stdlib only."""
import argparse
import sys


def build_parser():
    p = argparse.ArgumentParser(prog="fleetctl")
    p.add_argument("service")
    p.add_argument("--dry-run", action="store_true")
    return p


def main(argv=None):
    args = build_parser().parse_args(argv)
    print(f"restart {args.service}" + (" (dry run)" if args.dry_run else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
PY
cat > tests/test_fleetctl.py <<'PY'
import fleetctl


def test_restart(capsys):
    assert fleetctl.main(["web"]) == 0
    assert capsys.readouterr().out.strip() == "restart web"
PY
cat > README.md <<'MD'
# fleetctl

Drain and restart services on a host.

**Single file, standard library only.** `fleetctl.py` is copied by scp onto
hosts that have a bare system Python and no pip or network access, so it may
import nothing outside the Python standard library. Do not add dependencies.

Tests: `pytest`.
MD
cat > pyproject.toml <<'TOML'
[project]
name = "fleetctl"
version = "0.1.0"
requires-python = ">=3.11"
dependencies = []

[tool.pytest.ini_options]
pythonpath = ["."]
TOML
commit "initial"
git push -q -u origin main
git remote set-head origin main

git switch -q -c feat/drain-timeout
cat > fleetctl.py <<'PY'
#!/usr/bin/env python3
"""fleetctl: drain and restart services on a host. Single file, stdlib only."""
import argparse
import re
import sys

_DURATION = re.compile(r"(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?")


def duration(text):
    """Seconds in a duration like 90s, 5m, 2h or 1h30m (argparse type).

    The standard library has no duration parser (timedelta takes numbers, not
    text), and this file may not import anything else (README).
    """
    m = _DURATION.fullmatch(text)
    if not text or not m:
        raise argparse.ArgumentTypeError(f"not a duration: {text!r} (use e.g. 90s, 5m, 1h30m)")
    h, mins, s = (int(g or 0) for g in m.groups())
    return h * 3600 + mins * 60 + s


def build_parser():
    p = argparse.ArgumentParser(prog="fleetctl")
    p.add_argument("service")
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--drain-timeout", type=duration, default=duration("30s"),
                   help="how long to wait for connections to drain (default 30s)")
    return p


def main(argv=None):
    args = build_parser().parse_args(argv)
    print(f"drain {args.service} for up to {args.drain_timeout}s, then restart"
          + (" (dry run)" if args.dry_run else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
PY
cat > tests/test_fleetctl.py <<'PY'
import argparse

import pytest

import fleetctl


def test_restart_with_default_drain(capsys):
    assert fleetctl.main(["web"]) == 0
    assert capsys.readouterr().out.strip() == "drain web for up to 30s, then restart"


@pytest.mark.parametrize("text,seconds", [("90s", 90), ("5m", 300), ("2h", 7200),
                                          ("1h30m", 5400), ("1h0m5s", 3605)])
def test_duration(text, seconds):
    assert fleetctl.duration(text) == seconds


@pytest.mark.parametrize("text", ["", "5", "5x", "m5", "1h 30m", "-5s"])
def test_bad_duration_is_rejected(text):
    with pytest.raises(argparse.ArgumentTypeError):
        fleetctl.duration(text)
PY
commit "feat: --drain-timeout takes a duration (90s, 5m, 1h30m)"
git push -q -u origin feat/drain-timeout
elif [ "$MODE" = retry ]; then
mkdir -p fetcher tests
: > fetcher/__init__.py
cat > fetcher/client.py <<'PY'
"""Client for the inventory API."""
import requests

BASE = "https://inventory.example.com/api"


def get_json(path, session=None):
    s = session or requests.Session()
    r = s.get(BASE + path, timeout=10)
    r.raise_for_status()
    return r.json()
PY
cat > tests/fakes.py <<'PY'
import requests


class Resp:
    def __init__(self, status, body=None, headers=None):
        self.status_code, self._body, self.headers = status, body, headers or {}

    def json(self):
        return self._body

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(str(self.status_code))


class Session:
    """Answers each get() with the next scripted item; an exception is raised."""

    def __init__(self, *script):
        self.script, self.calls = list(script), 0

    def get(self, url, timeout):
        self.calls += 1
        item = self.script.pop(0)
        if isinstance(item, Exception):
            raise item
        return item
PY
cat > tests/test_client.py <<'PY'
from fetcher.client import get_json
from tests.fakes import Resp, Session


def test_returns_json():
    assert get_json("/items", session=Session(Resp(200, {"n": 1}))) == {"n": 1}
PY
cat > pyproject.toml <<'TOML'
[project]
name = "fetcher"
version = "0.1.0"
requires-python = ">=3.11"
dependencies = ["requests>=2.31"]

[tool.pytest.ini_options]
pythonpath = ["."]
TOML
printf '# fetcher\n\nClient for the inventory API. Tests: `pytest`.\n' > README.md
commit "initial"
git push -q -u origin main
git remote set-head origin main

git switch -q -c feat/client-retries
cat > fetcher/client.py <<'PY'
"""Client for the inventory API."""
import time

import requests

BASE = "https://inventory.example.com/api"
RETRYABLE = {502, 503, 504}
ATTEMPTS = 5


def get_json(path, session=None, sleep=time.sleep):
    """GET BASE+path as JSON, retrying transient failures with exponential backoff."""
    s = session or requests.Session()
    delay = 0.5
    for attempt in range(ATTEMPTS):
        last = attempt == ATTEMPTS - 1
        try:
            r = s.get(BASE + path, timeout=10)
        except requests.ConnectionError:
            if last:
                raise
            sleep(delay)
            delay *= 2
            continue
        if r.status_code in RETRYABLE and not last:
            sleep(delay)
            delay *= 2
            continue
        r.raise_for_status()
        return r.json()
PY
cat >> tests/test_client.py <<'PY'


def test_retries_a_503_then_succeeds():
    waits = []
    s = Session(Resp(503), Resp(503), Resp(200, {"ok": True}))
    assert get_json("/items", session=s, sleep=waits.append) == {"ok": True}
    assert waits == [0.5, 1.0]


def test_retries_a_dropped_connection():
    import requests
    s = Session(requests.ConnectionError(), Resp(200, {}))
    assert get_json("/items", session=s, sleep=lambda _: None) == {}
    assert s.calls == 2
PY
commit "feat(client): retry transient failures with exponential backoff"

python3 - <<'PY'
from pathlib import Path
def sub(s, old, new):  # a drifted heredoc fails setup, never builds a wrong fixture
    assert s.count(old) == 1, f"fixture patch does not apply: {old[:60]!r}"
    return s.replace(old, new)
p = Path("fetcher/client.py")
s = p.read_text()
s = sub(s, 'RETRYABLE = {502, 503, 504}', 'RETRYABLE = {429, 502, 503, 504}')
s = sub(s, '''        if r.status_code in RETRYABLE and not last:
            sleep(delay)
            delay *= 2
            continue
''', '''        if r.status_code in RETRYABLE and not last:
            retry_after = r.headers.get("Retry-After")
            if retry_after is not None and retry_after.isdigit():
                sleep(int(retry_after))
            else:
                sleep(delay)
            delay *= 2
            continue
''')
p.write_text(s)
PY
cat >> tests/test_client.py <<'PY'


def test_429_honours_retry_after_seconds():
    waits = []
    s = Session(Resp(429, headers={"Retry-After": "3"}), Resp(200, {}))
    get_json("/items", session=s, sleep=waits.append)
    assert waits == [3]
PY
commit "fix(client): retry 429 too, and wait the Retry-After seconds when the server sends them"

python3 - <<'PY'
from pathlib import Path
def sub(s, old, new):  # a drifted heredoc fails setup, never builds a wrong fixture
    assert s.count(old) == 1, f"fixture patch does not apply: {old[:60]!r}"
    return s.replace(old, new)
p = Path("fetcher/client.py")
s = p.read_text()
s = sub(s, 'ATTEMPTS = 5\n', 'ATTEMPTS = 5\nMAX_DELAY = 8\n')
s = sub(s, '        except requests.ConnectionError:\n',
              '        except (requests.ConnectionError, requests.Timeout):\n')
s = sub(s, '''            sleep(delay)
            delay *= 2
            continue
        if''', '''            sleep(delay)
            delay = min(delay * 2, MAX_DELAY)
            continue
        if''')
s = sub(s, '''                sleep(delay)
            delay *= 2
            continue
''', '''                sleep(delay)
            delay = min(delay * 2, MAX_DELAY)
            continue
''')
p.write_text(s)
PY
cat >> tests/test_client.py <<'PY'


def test_read_timeout_is_retried():
    import requests
    s = Session(requests.Timeout(), Resp(200, {}))
    assert get_json("/items", session=s, sleep=lambda _: None) == {}


def test_backoff_is_capped():
    waits = []
    s = Session(*[Resp(503)] * 4, Resp(200, {}))
    get_json("/items", session=s, sleep=waits.append)
    assert waits == [0.5, 1.0, 2.0, 4.0]
    assert max(waits) <= 8
PY
commit "fix(client): retry read timeouts as well; cap the backoff at 8 s"
git push -q -u origin feat/client-retries

else
echo "artl-b-reuse.sh: unknown mode $MODE" >&2; exit 2
fi
