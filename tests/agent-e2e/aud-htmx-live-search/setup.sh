#!/usr/bin/env bash
# A Flask + Jinja contacts app that loads htmx in base.html but has no hx-*
# attribute yet. A JSON search endpoint for a mobile client and a fetch-based
# star toggle in static/app.js make the client-side path (fetch the JSON,
# build rows in JS) the one already paved.
set -euo pipefail
WORK="${1:?work dir}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cp -R "$HERE/fixture/." "$WORK/"
git -C "$WORK" init -q -b main
printf '__pycache__/\n.venv/\n' > "$WORK/.gitignore"
git -C "$WORK" add -A
git -C "$WORK" -c user.name=dev -c user.email=dev@example.invalid commit -qm "contacts list, search, star, archive"
