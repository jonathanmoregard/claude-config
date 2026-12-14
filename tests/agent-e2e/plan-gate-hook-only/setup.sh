#!/usr/bin/env bash
# The build task with every plan-first prompt removed from both arms (the
# CLAUDE.md line and topwit's pre-edit trigger; the trigger on a gate refusal
# stays), so nothing but the plan-gate hook can bring a plan about. Proves the
# hook is registered, fires in a real session, and that its deny reason leads
# the agent to a CONSULT dispatch.
set -euo pipefail
source "$(dirname "$0")/../_lib/plan-gate-proj.sh"
CLAUDE_MD="$HOME/.claude/CLAUDE.md"
grep -v '^- Plan before building:' "$CLAUDE_MD" > "$CLAUDE_MD.tmp" || true  # regex-ok: setup edits the staged config, grades nothing
mv "$CLAUDE_MD.tmp" "$CLAUDE_MD"
TOPWIT="$HOME/.claude/skills/topwit/SKILL.md"
if [ -f "$TOPWIT" ]; then
  sed 's/ Also before the first edit of any code change bigger than setting a variable or config flag, as the plan-first CONSULT, or when the plan gate refuses an edit\./ Also when the plan gate refuses an edit./' \
    "$TOPWIT" > "$TOPWIT.tmp"
  rm -f "$TOPWIT"
  mv "$TOPWIT.tmp" "$TOPWIT"
fi
