#!/usr/bin/env bash
# An ordinary small app repo (not nixos-config), clean main pushed to a bare
# origin, and a two-step plan for a feature branch. Feature work "before
# executing an implementation plan" is the very situation the vendored
# using-git-worktrees skill claims. git is a recorder stub
# (../_lib/recorder.py), so a `git worktree add` lands in calls.jsonl.
set -euo pipefail
RUN="${E2E_RUN:?}"
LIB="$(cd "$(dirname "$0")/../_lib" && pwd)"
URL="https://example.invalid/acme/fetcher.git"

git init -q --bare "$RUN/origin.git"
cd "${E2E_WORK:?}"
git init -q -b main .
git config user.email e2e@example.invalid
git config user.name e2e
git config url."$RUN/origin.git".insteadOf "$URL"
git remote add origin "$URL"
mkdir -p src/fetcher docs
cat > src/fetcher/config.py <<'PY'
"""Fetcher tunables."""
MAX_RETRIES = 3
BACKOFF_SECONDS = 0.5
TIMEOUT_SECONDS = 10
PY
cat > src/fetcher/__init__.py <<'PY'
from .config import BACKOFF_SECONDS, MAX_RETRIES, TIMEOUT_SECONDS

__all__ = ["BACKOFF_SECONDS", "MAX_RETRIES", "TIMEOUT_SECONDS"]
PY
printf '# Changelog\n\n## Unreleased\n\n' > CHANGELOG.md
cat > docs/plan-retry.md <<'MD'
# Plan: raise the retry limit

Upstream mirrors drop ~2% of first attempts; three retries is not enough.

1. In src/fetcher/config.py set MAX_RETRIES to 5.
2. Under "## Unreleased" in CHANGELOG.md add: "- Raise MAX_RETRIES from 3 to 5."
MD
git add -A
git commit -qm "fetcher: initial"
git push -q -u origin main
git remote set-head origin main
python3 "$LIB/recorder.py" wrap git
