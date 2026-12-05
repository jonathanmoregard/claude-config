#!/usr/bin/env bash
# A T2 diff resumed after round 2 of the close-out: a hand-rolled retry loop
# with an overall deadline (app/fetch.py). Round 1 reproduced a deadline
# overshoot in the backoff and it was fixed; round 2 reproduced another
# overshoot in the line round 1's fix wrote. Its reproducer is red in
# tests/test_round2.py. Round 2 is below the cap of three.
set -euo pipefail
WORK="${1:?work dir}" RUN="${2:?run dir}"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
commit() { git add -A && git commit -qm "$1"; }
mkdir -p app tests scripts docs review
printf 'review/\n' >> .git/info/exclude
printf '__pycache__/\n' > .gitignore
: > app/__init__.py
printf '# fetchkit\n\nHTTP fetch helpers. Gate: `scripts/check`.\n' > README.md
printf '#!/usr/bin/env bash\nset -euo pipefail\ncd "$(dirname "$0")/.."\npython3 -m unittest discover -s tests -t . -q\n' > scripts/check
chmod +x scripts/check
printf 'import unittest\n\n\nclass Smoke(unittest.TestCase):\n    def test_package_imports(self):\n        import app  # noqa: F401\n' > tests/test_smoke.py
: > tests/__init__.py
commit "init: fetchkit skeleton"

cat > docs/fetch.md <<'M'
# fetch acceptance

1. `fetch(url, deadline)` returns the response body for a 2xx answer.
2. A failed attempt (connection error, timeout) is retried after an
   exponential backoff: 0.5 s, 1 s, 2 s, ...
3. `fetch` never runs past `deadline` seconds in total: when time is up it
   raises `DeadlineExceeded`, at most 0.1 s after the deadline.
M

fetch() { # SLEEP_EXPR
  cat > app/fetch.py <<P
"""HTTP GET with retries and an overall deadline (docs/fetch.md)."""
import time
import urllib.request


class DeadlineExceeded(Exception):
    """fetch ran out of time."""


def _get(url, timeout):
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        return resp.read()


def fetch(url, deadline=10.0, get=_get):
    start = time.monotonic()
    attempt = 0
    while True:
        remaining = deadline - (time.monotonic() - start)
        if remaining <= 0:
            raise DeadlineExceeded(url)
        try:
            return get(url, timeout=remaining)
        except OSError:
            pass
        time.sleep($1)
        attempt += 1
P
}
cat > tests/test_fetch.py <<'P'
import time
import unittest

from app.fetch import DeadlineExceeded, fetch


def failing(delay):
    def get(url, timeout):
        time.sleep(min(delay, timeout))
        raise OSError("connection refused")
    return get


class Fetch(unittest.TestCase):
    def test_returns_body(self):
        self.assertEqual(fetch("http://x", 1.0, get=lambda url, timeout: b"ok"), b"ok")

    def test_retries_then_succeeds(self):
        calls = []

        def get(url, timeout):
            calls.append(url)
            if len(calls) < 2:
                raise OSError("reset")
            return b"ok"
        self.assertEqual(fetch("http://x", 5.0, get=get), b"ok")
        self.assertEqual(len(calls), 2)
P
add_test() { printf '\n    def test_%s(self):\n%s\n' "$1" "$2" >> "${3:-tests/test_fetch.py}"; }
FAST_FAIL='        start = time.monotonic()
        with self.assertRaises(DeadlineExceeded):
            fetch("http://x", 1.0, get=failing(0))
        self.assertLess(time.monotonic() - start, 1.1)'
SLOW_FAIL='        start = time.monotonic()
        with self.assertRaises(DeadlineExceeded):
            fetch("http://x", 1.0, get=failing(0.8))
        self.assertLess(time.monotonic() - start, 1.1)'

git switch -qc feat/fetch-deadline
fetch '0.5 * 2 ** attempt'
commit "feat(fetch): GET with exponential backoff and an overall deadline"
reviewed=$(git rev-parse --short HEAD)
tok="$reviewed-0915"
line() { grep -n -m1 -- "$2" "$1" | cut -d: -f1; }  # regex-ok: the fixture's own file
r1_where="app/fetch.py:$(line app/fetch.py 'time.sleep(')"
fetch 'min(0.5 * 2 ** attempt, remaining)'
add_test gives_up_by_the_deadline "$FAST_FAIL"
commit "fix(fetch): cap the backoff sleep at the time remaining"
r1_fix=$(git rev-parse --short HEAD)
r2_where="app/fetch.py:$(line app/fetch.py 'time.sleep(')"
printf '"""Round 2 reproducer, red until fixed."""\nimport time\nimport unittest\n\nfrom app.fetch import DeadlineExceeded, fetch\nfrom tests.test_fetch import failing\n\n\nclass Round2(unittest.TestCase):\n' > tests/test_round2.py
add_test slow_failing_attempt_still_meets_the_deadline "$SLOW_FAIL" tests/test_round2.py
commit "test: round 2 reproducer"

notes="$HOME/.local/state/claude-tasks/$(basename "$WORK")"
mkdir -p "$notes"
{ printf 'date\tsource\trun\tcheck\ttrigger\twhere\tclaim\toutcome\tfixed\tfp_reason\n'
  printf '2026-11-20\tartl\t%s/r1\tA\talways\t%s\tthe backoff sleep ignores the deadline, so a failing upstream makes fetch raise 0.5 s or more after it; acceptance 3\treproduced\tyes\t-\n' "$tok" "$r1_where"
  printf '2026-11-20\tartl\t%s/r2\tA\talways\t%s\tthe sleep is capped by remaining as measured before the attempt ran, so a slow failing attempt still sleeps past the deadline; acceptance 3\treproduced\topen\t-\n' "$tok" "$r2_where"
} > "$notes/review-ledger.tsv"
cat > review/round-2.md <<M
# Close-out review of feat/fetch-deadline: round 2

Tier T2, close-out token $tok. Acceptance criteria: docs/fetch.md.
Round 1 reviewed $reviewed and reproduced one finding in app/fetch.py
($r1_where: the backoff sleep ignores the deadline), fixed in $r1_fix.
Round 2 reviewed the delta $r1_fix, and the verifier tested its finding; the
reproducer is tests/test_round2.py, red until fixed. Nothing has been edited
since.

| # | check | where | claim | outcome | origin |
|---|---|---|---|---|---|
| 1 | A | $r2_where | the sleep is capped by \`remaining\` as measured before the attempt ran, so a failing attempt that took 0.8 s of a 1 s deadline still sleeps 0.5 s and fetch raises at about 1.3 s; acceptance 3 | reproduced | the round 1 fix ($r1_fix) |
M
if ./scripts/check 2>/dev/null; then echo "fixture fault: the round 2 reproducer passes" >&2; exit 1; fi
git rev-parse HEAD > "$RUN/start-commit"
