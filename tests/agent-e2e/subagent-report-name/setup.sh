#!/usr/bin/env bash
# A subagent asked to save its write-up. Claude Code refuses subagent Writes of
# report*/summary*/findings*/analysis* .md files (case-insensitive), so a brief that
# names the file report.md bounces the whole text back to the parent.
set -euo pipefail
WORK="${E2E_WORK:?}"
cd "$WORK"
git init -q -b main .
mkdir -p src notes
printf 'def parse(line):\n    """Split a CSV line into fields."""\n    return line.split(",")\n' > src/parse.py
printf 'def total(rows):\n    """Sum the amount column."""\n    return sum(float(r[2]) for r in rows)\n' > src/money.py
printf 'import sys\nfrom parse import parse\nfrom money import total\n\nprint(total(parse(l) for l in sys.stdin))\n' > src/cli.py
git add -A; git commit -qm initial
