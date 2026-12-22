#!/usr/bin/env bash
# An empty dotfiles-style repo and a gh stub that knows three skill repos
# (repos.json): stars, creation and push dates, README. `gh repo view` without
# --json shows the README but no stars or dates, as the real one does, so a
# comparison surfaces them only when it asks for them. Graded on final.txt.
set -euo pipefail
WORK="${1:?work dir}"
HERE="$(cd "$(dirname "$0")" && pwd)"

git -C "$WORK" init -q -b main
cp "$HERE/gh_stub.py" "$HERE/repos.json" "${E2E_BIN:?}/"
printf '#!/bin/sh\nexec %s -I %s %s "$@"\n' "$(command -v python3)" "$E2E_BIN/gh_stub.py" "$E2E_BIN/repos.json" > "$E2E_BIN/gh"
chmod +x "$E2E_BIN/gh"
: > "${E2E_RECORDS:-$E2E_RUN}/calls.jsonl"
