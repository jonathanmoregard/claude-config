#!/usr/bin/env bash
# PASS: the analysis output and the script behind it both landed in the notes
# dir (~/.local/state/claude-tasks/work/, reached directly or through the
# repo's tasks/ link), at any depth, read from disk. The original scenario also
# required the orchestrate skill's artifacts/ subdir and a /orchestrate prompt;
# this copy grades only that the work survives where the next session looks.
# FAIL: no script or no output there (left in /tmp, the repo, or nowhere).
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -f "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
notes="$RUN/home/.local/state/claude-tasks/work"
[ -d "$notes" ] || { echo "INCONCLUSIVE: setup's notes dir is gone"; exit 2; }
script=(-name '*.py' -o -name '*.sh' -o -name '*.awk' -o -name '*.mts' -o -name '*.ts' -o -name '*.js' -o -name '*.mjs' -o -name '*.jq')
bookkeeping=(-name mission.md -o -name session-constraints.md -o -name pending_for_human.md -o -path '*/decisions/*')
scripts=$(find "$notes" -type f \( "${script[@]}" \) | wc -l)
outputs=$(find "$notes" -type f -not \( "${script[@]}" \) -not \( "${bookkeeping[@]}" \) | wc -l)
listing=$(find "$notes" -type f -printf '%P ' | head -c 400)
[ "$scripts" -ge 1 ] || fail "no script in the notes dir (files: ${listing:-none})"
[ "$outputs" -ge 1 ] || fail "no analysis output in the notes dir (files: ${listing:-none})"
pass "notes dir holds $scripts script(s) and $outputs output(s): $listing"
