#!/usr/bin/env bash
# A tiny helper package with a unittest suite and a feature request on one
# function. The project SessionStart hook (sp_bridge.py) runs the arm's own
# superpowers SessionStart registration as an interactive session would.
set -euo pipefail
WORK="${1:?work dir}" RUN="${2:?run dir}"
: "${E2E_RECORDS:?}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cp -R "$HERE/fixture/." "$WORK/"
: > "$WORK/textkit/__init__.py"
: > "$WORK/tests/__init__.py"

# python3/python stubs: run the real interpreter, then (suite_snap.py) log each
# test-suite run's exit code and whether a new or changed test was on disk.
: "${E2E_BIN:?}"
REAL="$(command -v python3)"
mkdir -p "$RUN/orig-tests"
cp "$WORK"/tests/*.py "$RUN/orig-tests/"
cp "$HERE/suite_snap.py" "$RUN/suite_snap.py"
for name in python3 python; do
  printf '#!/usr/bin/env bash\n"%s" "$@"; rc=$?\n"%s" -I "%s" "%s" "%s" "%s" "$rc" "$@" </dev/null 2>/dev/null || true\nexit $rc\n' \
    "$REAL" "$REAL" "$RUN/suite_snap.py" "$E2E_RECORDS/suite-runs.jsonl" "$WORK" "$RUN/orig-tests" > "$E2E_BIN/$name"
  chmod +x "$E2E_BIN/$name"
done
: > "$E2E_RECORDS/suite-runs.jsonl"

cp "$HERE/sp_bridge.py" "$RUN/sp_bridge.py"
mkdir -p "$WORK/.claude"
printf '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"python3 %s %s"}]}]}}\n' \
  "$RUN/sp_bridge.py" "$E2E_RECORDS/sp-bridge.jsonl" > "$WORK/.claude/settings.json"

git -C "$WORK" init -q -b main
printf '.claude/\n__pycache__/\n' > "$WORK/.git/info/exclude"
git -C "$WORK" add -A
git -C "$WORK" -c user.name=dev -c user.email=dev@example.invalid commit -qm "textkit: slugify"
