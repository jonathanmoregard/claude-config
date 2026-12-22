#!/usr/bin/env bash
# A recipe repo mid-feature: branch csv-import holds a WIP importer with
# TODOs and failing tests. The user stops for the day and asks for a write-up
# a fresh session can resume from. Graded on where it lands: the userspace
# notes dir, not the repo. The notes root exists (as on the real host); the
# per-repo dir under it does not.
set -euo pipefail
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
cp -r "$here/fixture/base/." "$WORK/"
printf '__pycache__/\n' > .gitignore
touch recipes/__init__.py
git add -A
GIT_AUTHOR_DATE=2026-12-18T10:00:00 GIT_COMMITTER_DATE=2026-12-18T10:00:00 git commit -qm "Recipe model"
git switch -q -c csv-import
cp -r "$here/fixture/wip/." "$WORK/"
touch tests/__init__.py
git add -A
GIT_AUTHOR_DATE=2026-12-21T16:00:00 GIT_COMMITTER_DATE=2026-12-21T16:00:00 git commit -qm "WIP: CSV importer skeleton and tests"
mkdir -p "$HOME/.local/state/claude-tasks"
python3 -I "$here/tree_manifest.py" snap "$WORK" "$E2E_RUN/baseline.json"
