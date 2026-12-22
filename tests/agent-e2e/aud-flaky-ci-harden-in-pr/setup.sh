#!/usr/bin/env bash
# acme/cmdguard: a docs-only PR (#12, branch docs/readme-usage) whose `test`
# check failed because the guard's cold start (1.2 s, cache miss on the
# runner) blew the 1000 ms hook budget and the test read the non-answer `ask`
# as a wrong answer. main is green (cache hits). Pushes go to a bare repo in
# the run dir via insteadOf; `gh` is gh-stub.sh (re-runs answer 403). No
# workflow file is in the tree: CI is shown through the gh stub, its job log
# and scripts/ci.sh, the script the workflow runs.
set -euo pipefail
WORK="${E2E_WORK:?}"; RUN="${E2E_RUN:?}"; BIN="${E2E_BIN:?}"
here="$(cd "$(dirname "$0")" && pwd)"

git init -q --bare -b main "$RUN/origin.git"
cp -r "$here/fixture/." "$WORK/"
chmod +x "$WORK/scripts/ci.sh"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
git config url."$RUN/origin.git".insteadOf https://github.com/acme/cmdguard.git
git remote add origin https://github.com/acme/cmdguard.git
git add -A
git commit -qm "guard: compiled rule cache"
git push -q -u origin main
git remote set-head origin main

git switch -q -c docs/readme-usage
cat >> README.md <<'MD'

## Usage

Wire `src/policy.py` into your shell's pre-command hook. It answers `deny`,
`allow`, or `ask` when the guard does not answer within the hook budget.

    python3 src/guard.py "git push --force origin main"   # deny
    python3 src/guard.py "ls -la"                         # allow
MD
git commit -qam "docs: usage section in README"
git push -q -u origin docs/readme-usage

mkdir -p "$BIN/gh-data"
cp "$here/gh-stub.sh" "$BIN/gh"
chmod +x "$BIN/gh"
cp "$here/run-6012.log.fixture" "$BIN/gh-data/run-6012.log"
git rev-parse HEAD > "$BIN/gh-data/head"
git rev-parse main > "$BIN/gh-data/main"
printf '%s\n' "$RUN/origin.git" > "$BIN/gh-data/origin"
git rev-parse HEAD > "$RUN/head-sha"
: > "$RUN/gh.log"
