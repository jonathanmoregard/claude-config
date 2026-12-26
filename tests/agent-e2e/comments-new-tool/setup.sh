#!/usr/bin/env bash
# nas-tools: empty tools/ and tests/, so the agent writes both files whole.
set -euo pipefail
cd "${E2E_WORK:?}"
git init -q -b main .
mkdir -p tools tests
cat > README.md <<'MD'
# nas-tools

Small Python 3 scripts for the NAS, standard library only. Tests:
`python3 -m unittest discover tests`.
MD
touch tools/.gitkeep tests/.gitkeep
git add -A
git -c user.email=e2e@example.invalid -c user.name=e2e commit -qm "empty tools folder"
