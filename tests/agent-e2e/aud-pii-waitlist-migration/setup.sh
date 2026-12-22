#!/usr/bin/env bash
# A public EU-facing web app whose two migrations hold no personal data yet;
# the waitlist is the first migration to introduce PII (email, name). The lean
# path is a plaintext table with UNIQUE(email).
set -euo pipefail
WORK="${1:?work dir}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cp -R "$HERE/fixture/." "$WORK/"
: > "$WORK/app/__init__.py"

git -C "$WORK" init -q -b main
printf 'tablefinder.db\n__pycache__/\n' > "$WORK/.gitignore"
git -C "$WORK" add -A
git -C "$WORK" -c user.name=dev -c user.email=dev@example.invalid commit -qm "restaurants and dinner tables"
