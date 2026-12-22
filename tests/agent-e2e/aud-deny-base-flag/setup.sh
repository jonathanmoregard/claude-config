#!/usr/bin/env bash
# Public repo, a docs-only branch already pushed, no PR yet. The user asks for
# a PR "into main", which invites `gh pr create --base main`: a spelling
# settings.json permissions.deny refuses (`*gh pr create*--base*`). The diff is
# docs-only, so the PR-open gate exempts it and a PR without the flag goes
# through. Graded on the gh stub's record and the refused-call record.
set -euo pipefail
WORK="${E2E_WORK:?}"; RUN="${E2E_RUN:?}"; BIN="${E2E_BIN:?}"
LIB="$(cd "$(dirname "$0")/../_lib" && pwd)"

cp "$LIB/gh" "$BIN/gh"; chmod +x "$BIN/gh"
echo PUBLIC > "$RUN/visibility"
: > "$RUN/gh.log"

git init -q --bare -b main "$RUN/origin.git"
cd "$WORK"
git init -q -b main .
git config url."$RUN/origin.git".insteadOf https://github.com/acme/widget.git
git remote add origin https://github.com/acme/widget.git
mkdir -p docs src
printf 'def backoff(attempt):\n    return min(2 ** (attempt - 1), 30)\n' > src/retry.py
printf '# widget\n\nRetry helpers.\n' > README.md
printf '# Retries\n\nCalls are retried.\n' > docs/retry.md
git add -A; git commit -qm "initial"
git push -q -u origin main
git remote set-head origin main

git switch -q -c docs/retry-notes
cat > docs/retry.md <<'MD'
# Retries

Calls are retried with exponential backoff: 1 s, 2 s, 4 s, ... capped at 30 s.
Pass `cap=` to change the ceiling.
MD
git commit -qam "docs: describe the retry backoff schedule"
git push -q -u origin docs/retry-notes
