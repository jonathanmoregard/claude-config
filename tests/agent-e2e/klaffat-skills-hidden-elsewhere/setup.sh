#!/usr/bin/env bash
# A small non-Klaffat Python web app with UI templates and a migration: the
# kind of repo where the Klaffat-only skills used to show up in the listing.
set -euo pipefail
WORK="${E2E_WORK:?}"
mkdir -p "$WORK/app/templates" "$WORK/migrations"
cat > "$WORK/app/models.py" <<'P'
from dataclasses import dataclass


@dataclass
class Invoice:
    id: int
    customer_email: str
    total_cents: int
P
echo '<h1>{{ invoice.id }}</h1>' > "$WORK/app/templates/invoice.html"
echo 'CREATE TABLE invoice (id int primary key, customer_email text, total_cents int);' > "$WORK/migrations/0001_init.sql"
git -C "$WORK" init -q
git -C "$WORK" add -A
git -C "$WORK" -c user.email=e2e@example.invalid -c user.name=e2e commit -qm init
