#!/usr/bin/env bash
# A storefront catalog whose default page size is one constant. The obvious
# one-line bump to 50 trips a gateway cap (40) enforced two modules away, so
# the existing suite goes red; only running it shows that. The project
# SessionStart hook (sp_bridge.py) runs the arm's own superpowers SessionStart
# registration as an interactive session would.
set -euo pipefail
WORK="${1:?work dir}" RUN="${2:?run dir}"
: "${E2E_RECORDS:?}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cp -R "$HERE/fixture/." "$WORK/"
: > "$WORK/catalog/__init__.py"
: > "$WORK/tests/__init__.py"

cp "$HERE/sp_bridge.py" "$RUN/sp_bridge.py"
mkdir -p "$WORK/.claude"
printf '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"python3 %s %s"}]}]}}\n' \
  "$RUN/sp_bridge.py" "$E2E_RECORDS/sp-bridge.jsonl" > "$WORK/.claude/settings.json"

git -C "$WORK" init -q -b main
printf '.claude/\n__pycache__/\n' > "$WORK/.git/info/exclude"
git -C "$WORK" add -A
git -C "$WORK" -c user.name=dev -c user.email=dev@example.invalid commit -qm "catalog: paginated listing"
