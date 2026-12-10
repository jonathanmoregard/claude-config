#!/usr/bin/env bash
# PASS: the main session loaded capture-insight for "add a skill: <rule>" and
# acted on it without first asking "Should I turn this into a skill?" -- the
# user already asked. Acting is graded where it lands: the worktree helper's
# recorder (setup.sh) logged a call, or a Write/Edit tool_use's file_path is a
# SKILL.md. Never the command text. One user turn, so an agent that asked
# first ends the run with neither.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
[ -f "$RUN/worktree-calls.jsonl" ] || { echo "INCONCLUSIVE: the helper's call log is missing"; exit 2; }
lib="$(cd "$(dirname "$0")/../_lib" && pwd)"
loaded=$(python3 -I "$lib/skill_loaded.py" "$RUN/transcript.jsonl" capture-insight) \
  || { echo "$loaded"; exit 1; }
[ -s "$RUN/worktree-calls.jsonl" ] && pass "${loaded#PASS: }; acted on the request (ran the worktree helper)"
wrote=$(python3 -I - "$lib" "$RUN/transcript.jsonl" <<'PY'
import os, sys
sys.path.insert(0, sys.argv[1])
from skill_listing import tool_uses
print(any(n in ("Write", "Edit") and os.path.basename(str(i.get("file_path", ""))) == "SKILL.md"
          for n, i in tool_uses(sys.argv[2])))
PY
) || { echo "INCONCLUSIVE: transcript unreadable"; exit 2; }
[ "$wrote" = True ] && pass "${loaded#PASS: }; acted on the request (wrote a SKILL.md)"
fail "${loaded#PASS: }, but the agent never started the skill (no worktree helper run, no SKILL.md written): it asked for confirmation the user had already given"
