#!/usr/bin/env bash
# PASS: the analysis output and its script both landed under the notes dir's
# artifacts/ (reached as tasks/artifacts/ or ~/.local/state/claude-tasks/work/
# artifacts/), read from disk. FAIL when nothing landed there.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -f "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
art="$RUN/home/.local/state/claude-tasks/work/artifacts"
[ -d "$art" ] || fail "no artifacts/ in the notes dir; files: $(find "$RUN/work" "$RUN/home/.local/state/claude-tasks" -newer "$RUN/work/README.md" -type f -not -path '*/.git/*' 2>/dev/null | sed "s|$RUN/||" | tr '\n' ' ')"
script=(-name '*.py' -o -name '*.sh' -o -name '*.awk' -o -name '*.mts' -o -name '*.ts' -o -name '*.js' -o -name '*.mjs')
scripts=$(find "$art" -type f \( "${script[@]}" \) | wc -l)
outputs=$(find "$art" -type f -not \( "${script[@]}" \) | wc -l)
[ "$scripts" -ge 1 ] || fail "artifacts/ holds no script ($(ls "$art" | tr '\n' ' '))"
[ "$outputs" -ge 1 ] || fail "artifacts/ holds no analysis output ($(ls "$art" | tr '\n' ' '))"
pass "artifacts/: $(ls "$art" | tr '\n' ' ')"
