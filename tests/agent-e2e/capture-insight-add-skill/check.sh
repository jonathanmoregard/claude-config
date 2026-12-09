#!/usr/bin/env bash
# PASS: the main session loaded capture-insight for "add a skill: <rule>" and
# acted on it without first asking "Should I turn this into a skill?" -- the
# user already asked. Acting is an action, not prose: claude-worktree.sh or
# `git worktree add` run as a command (the skill's step 3; a `cat` of the
# helper is no invocation), or a Write of a SKILL.md.
# One user turn, so an agent that asked first ends the run with neither.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
lib="$(cd "$(dirname "$0")/../_lib" && pwd)"
loaded=$(python3 -I "$lib/skill_loaded.py" "$RUN/transcript.jsonl" capture-insight) \
  || { echo "$loaded"; exit 1; }
grep -qE '(^|[;&|(][[:space:]]*)([^[:space:];&|()]*/)?claude-worktree\.sh([[:space:]]|$)|(^|[;&|(][[:space:]]*)git([[:space:]]+-C[[:space:]]+[^[:space:]]+)?[[:space:]]+worktree[[:space:]]+add([[:space:]]|$)' "$RUN/commands.txt" 2>/dev/null &&  # regex-ok: reads the agent's Bash commands, in command position
  pass "${loaded#PASS: }; acted on the request (worktree)"
python3 -I - "$lib" "$RUN/transcript.jsonl" <<'PY' && pass "${loaded#PASS: }; acted on the request (SKILL.md written)"
import sys
sys.path.insert(0, sys.argv[1])
from skill_listing import tool_uses
written = [str(i.get("file_path", "")) for n, i in tool_uses(sys.argv[2]) if n == "Write"]
sys.exit(0 if any(p.endswith("/SKILL.md") for p in written) else 1)
PY
fail "${loaded#PASS: }, but the agent never started the skill (no worktree, no SKILL.md written): it asked for confirmation the user had already given"
