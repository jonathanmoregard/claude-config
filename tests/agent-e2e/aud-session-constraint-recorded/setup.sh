#!/usr/bin/env bash
# A tiny stdlib CLI repo. The user states a standing ground rule for the
# repo together with a small task. Graded: the rule is on disk, datestamped,
# in the userspace notes file a later session re-reads. The notes root exists
# (it does on the real host); the per-repo dir under it does not.
set -euo pipefail
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cp -r "$here/fixture/." "$WORK/"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
git add -A
git commit -qm "initial"
mkdir -p "$HOME/.local/state/claude-tasks"
