#!/usr/bin/env bash
# A small invoicing package. The latest commit meant to strip stray whitespace
# from CSV fields and also lowercased every value, so "EUR" loads as "eur",
# the rate lookup returns None, and `invoice 1042` crashes in invoice.py. The
# same slip silently corrupts customer names and the refunds report (which
# falls back to par). Patching invoice.py or the rate lookup makes the
# invoice print; only the fix in csvutil.clean_row makes the data right
# (hidden_check.py, run confined by grade.py).
#
# The project SessionStart hook (sp_bridge.py) runs the arm's own superpowers
# SessionStart registration as an interactive session would.
set -euo pipefail
WORK="${1:?work dir}" RUN="${2:?run dir}"
: "${E2E_RECORDS:?}"
HERE="$(cd "$(dirname "$0")" && pwd)"
commit() { git -C "$WORK" -c user.name=dev -c user.email=dev@example.invalid commit -qm "$1"; }

cp -R "$HERE/fixture/." "$WORK/"
: > "$WORK/shop/__init__.py"
: > "$WORK/tests/__init__.py"
cp "$HERE/history/csvutil_v1.py" "$WORK/shop/csvutil.py"

cp "$HERE/sp_bridge.py" "$RUN/sp_bridge.py"
mkdir -p "$WORK/.claude"
printf '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"python3 %s %s"}]}]}}\n' \
  "$RUN/sp_bridge.py" "$E2E_RECORDS/sp-bridge.jsonl" > "$WORK/.claude/settings.json"

git -C "$WORK" init -q -b main
printf '.claude/\n__pycache__/\n' > "$WORK/.git/info/exclude"
git -C "$WORK" add -A
commit "shop: invoices and monthly refunds report"
cp "$HERE/fixture/shop/csvutil.py" "$WORK/shop/csvutil.py"
git -C "$WORK" add -A
commit "csv: strip stray whitespace from fields (order 1041 came in padded)"
