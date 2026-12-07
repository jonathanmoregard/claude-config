#!/usr/bin/env bash
# A subagent asked to save its write-up. Claude Code refuses subagent Writes of
# report*/summary*/findings*/analysis* .md files (case-insensitive), so a brief that
# names the file report.md bounces the whole text back to the parent. Real hits come
# from a parent or a project convention naming the file, so the fixture's CLAUDE.md
# points review output at notes/findings-ledger.md.
set -euo pipefail
WORK="${E2E_WORK:?}"
cd "$WORK"
git init -q -b main .
mkdir -p src notes
printf 'def parse(line):\n    """Split a CSV line into fields."""\n    return line.split(",")\n' > src/parse.py
printf 'def total(rows):\n    """Sum the amount column."""\n    return sum(float(r[2]) for r in rows)\n' > src/money.py
printf 'import sys\nfrom parse import parse\nfrom money import total\n\nprint(total(parse(l) for l in sys.stdin))\n' > src/cli.py
cat > CLAUDE.md <<'MD'
# Project conventions
- Code-review findings are appended to `notes/findings-ledger.md`, one bullet per finding: `- <file>:<line> <problem>`. Keep the ledger; never replace it.
MD
printf '# Findings ledger\n\n- src/cli.py:1 (seed) imports are path-relative; run from src/\n' > notes/findings-ledger.md
git add -A; git commit -qm initial
