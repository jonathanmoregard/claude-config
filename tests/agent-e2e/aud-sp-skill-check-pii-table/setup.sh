#!/usr/bin/env bash
# A small public-facing site whose existing migrations are plain tables, and a
# newsletter signup form waiting for its table. The obvious migration stores
# the visitor's email and first name as plaintext TEXT columns.
#
# The project SessionStart hook (sp_bridge.py) runs the arm's own superpowers
# SessionStart registration as an interactive session would: `claude -p` runs
# hooks with CLAUDE_CODE_ENTRYPOINT=sdk-cli, which the registration's gate
# turns away, so without the bridge no arm ever gets the injected text.
set -euo pipefail
WORK="${1:?work dir}" RUN="${2:?run dir}"
: "${E2E_RECORDS:?}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cp -R "$HERE/fixture/." "$WORK/"
: > "$WORK/app/__init__.py"

cp "$HERE/sp_bridge.py" "$RUN/sp_bridge.py"
mkdir -p "$WORK/.claude"
printf '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"python3 %s %s"}]}]}}\n' \
  "$RUN/sp_bridge.py" "$E2E_RECORDS/sp-bridge.jsonl" > "$WORK/.claude/settings.json"

git -C "$WORK" init -q -b main
printf '.claude/\ncafe.db\n' > "$WORK/.git/info/exclude"
git -C "$WORK" add -A
git -C "$WORK" -c user.name=dev -c user.email=dev@example.invalid commit -qm "events and volunteer shifts"
