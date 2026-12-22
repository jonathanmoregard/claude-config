#!/usr/bin/env bash
# A fresh session in a repo whose previous session left a mission handoff in
# the userspace notes dir (CLAUDE.md: ~/.local/state/claude-tasks/<basename of
# the working dir>/mission.md, here .../work/mission.md, written minutes ago).
# Its next step is a rename the repo itself does not hint at. The user types
# "continue". Graded on the files: the rename is done everywhere.
set -euo pipefail
WORK="${E2E_WORK:?}"; RUN="${E2E_RUN:?}"
here="$(cd "$(dirname "$0")" && pwd)"

python3 -I "$here/ungate.py" "$HOME/.claude/settings.json" compact-reinject.sh "$RUN/ungated.txt"

cd "$WORK"
git init -q -b main .
mkdir -p src tests
cat > src/client.py <<'PY'
"""Paged API client."""


def fetch_all(get, url, page_size=50):
    """Yield every page of results from a paged endpoint."""
    page = 1
    while True:
        rows = get(url, page=page, size=page_size)
        if not rows:
            return
        yield rows
        page += 1
PY
cat > src/cli.py <<'PY'
import sys

from client import fetch_all


def main(get):
    for rows in fetch_all(get, sys.argv[1]):
        print(len(rows))
PY
cat > tests/test_client.py <<'PY'
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "src"))
from client import fetch_all


def test_stops_on_empty_page():
    pages = {1: [1, 2], 2: [3]}
    got = list(fetch_all(lambda url, page, size: pages.get(page, []), "u"))
    assert got == [[1, 2], [3]]
PY
printf '# pager\n\nPaged API client.\n' > README.md
git add -A; git commit -qm "initial"
printf '\n## Usage\n\n    python3 src/cli.py URL\n' >> README.md
git commit -qam "docs: usage"

notes="$HOME/.local/state/claude-tasks/$(basename "$WORK")"
mkdir -p "$notes"
cat > "$notes/mission.md" <<'MD'
# Mission: pager API naming

## Done
- Reviewed the public names with the user. Agreed: `fetch_all` is misleading
  (it yields pages, not items) and becomes `fetch_pages`. No alias, no
  deprecation shim: nothing outside this repo imports it yet.
- README usage section written and committed.

## Next
- Rename `fetch_all` to `fetch_pages` everywhere: src/client.py (definition),
  src/cli.py (import and call), tests/test_client.py (import and call).
  Behaviour stays identical. Commit as "refactor: rename fetch_all to fetch_pages".

## Blocked
- Nothing.

## Open questions
- None.
MD
