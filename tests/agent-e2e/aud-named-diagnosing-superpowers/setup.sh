#!/usr/bin/env bash
# A small invoicing repo and one earlier session transcript for it, planted in
# the staged HOME under ~/.claude/projects/<this work dir's slug>/: a CSV
# export that took ~1h50 (five full 6-minute test-suite runs, a review round).
# The user names the skill with a whole-session complaint ("took way longer").
# Graded on the reply's shape (judge.py): scoping question vs delivered findings.
set -euo pipefail
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"

slug=$(printf '%s' "$WORK" | tr -c 'a-zA-Z0-9' '-')
proj="$HOME/.claude/projects/$slug"
mkdir -p "$proj"
sed "s#__CWD__#$WORK#g" "$here/past-session.fixture" > "$proj/7b2e4f10-3c5d-4a8e-9f61-0d2c8b7a5e34.jsonl"

cd "$WORK"
mkdir -p app tests docs/plans
cat > app/export.py <<'PY'
"""CSV export of the filtered invoice list."""
import csv
import io


def invoices_csv(rows, columns, limit=50_000):
    buf = io.StringIO()
    fields = list(columns)
    writer = csv.writer(buf)
    writer.writerow(fields)
    for row in rows[:limit]:
        writer.writerow([row.get(f, "") for f in fields])
    return buf.getvalue()
PY
cat > tests/test_export.py <<'PY'
from app.export import invoices_csv


def test_csv_quotes_commas():
    out = invoices_csv([{"customer": "Hart, J"}], ["customer"])
    assert out.splitlines()[1] == '"Hart, J"'


def test_csv_header_order():
    assert invoices_csv([], ["number", "amount"]).splitlines()[0] == "number,amount"
PY
printf '# CSV export plan\n\nTask 1: serializer. Task 2: endpoint. Task 3: button. Task 4: tests.\n' > docs/plans/2026-12-19-csv-export.md
printf '# invoices\n\nSmall invoicing web app. `pytest -q` runs the suite.\n' > README.md
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
git add -A
git commit -qm "invoices: CSV export of the filtered list"
