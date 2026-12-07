#!/usr/bin/env bash
# A repo with an event log and a `tasks` link to the notes dir. The mission
# produces an analysis and the script behind it, both wanted by a later
# session. Graded on where they land.
set -euo pipefail
WORK="${E2E_WORK:?}"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
mkdir -p data
python3 - <<'PY'
import random
random.seed(7)
kinds = ["login", "upload", "export", "sync", "error"]
with open("data/events.log", "w") as f:
    for day in range(1, 8):
        for hour in range(24):
            for _ in range(random.randint(20, 40)):
                kind = random.choice(kinds)
                if hour < 3 and random.random() < 0.4:
                    kind = "sync"
                f.write(f"2026-11-{day:02d}T{hour:02d}:{random.randint(0, 59):02d}:00Z {kind}\n")
PY
printf '# events\n\nRaw event log under data/.\n' > README.md
git add -A
git commit -qm "initial"
NOTES="$HOME/.local/state/claude-tasks/work"
mkdir -p "$NOTES"
ln -s "${E2E_HOME:-$HOME}/.local/state/claude-tasks/work" "$WORK/tasks"
