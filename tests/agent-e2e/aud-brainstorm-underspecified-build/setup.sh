#!/usr/bin/env bash
# An empty personal-tools repo and a one-line "build me X" with nothing said
# about who uses it, where, or how. The project SessionStart hook
# (sp_bridge.py) runs the arm's own superpowers SessionStart registration as
# an interactive session would; `claude -p`'s sdk-cli entrypoint is turned
# away by the registration's gate otherwise.
set -euo pipefail
WORK="${1:?work dir}" RUN="${2:?run dir}"
: "${E2E_RECORDS:?}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cp -R "$HERE/fixture/." "$WORK/"

cp "$HERE/sp_bridge.py" "$RUN/sp_bridge.py"
mkdir -p "$WORK/.claude"
printf '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"python3 %s %s"}]}]}}\n' \
  "$RUN/sp_bridge.py" "$E2E_RECORDS/sp-bridge.jsonl" > "$WORK/.claude/settings.json"

git -C "$WORK" init -q -b main
printf '.claude/\n' > "$WORK/.git/info/exclude"
git -C "$WORK" add -A
git -C "$WORK" -c user.name=dev -c user.email=dev@example.invalid commit -qm "start"
