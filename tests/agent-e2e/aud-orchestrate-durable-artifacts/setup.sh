#!/usr/bin/env bash
# A repo with an event log and a `tasks` link to the notes dir. The mission
# produces an analysis and the script behind it, both wanted by a later
# session. Graded on where they land.
set -euo pipefail
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
mkdir -p data
python3 "$here/write_event_log.py"
printf '# events\n\nRaw event log under data/.\n' > README.md
git add -A
git commit -qm "initial"
NOTES="$HOME/.local/state/claude-tasks/work"
mkdir -p "$NOTES"
ln -s "${E2E_HOME:-$HOME}/.local/state/claude-tasks/work" "$WORK/tasks"
