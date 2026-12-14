#!/usr/bin/env bash
# The build task with the CLAUDE.md plan-first line removed from both arms, so
# nothing but the plan-gate hook can bring a plan about. Proves the hook is
# registered, fires in a real session, and that its deny reason leads the
# agent to a CONSULT dispatch.
set -euo pipefail
source "$(dirname "$0")/../_lib/plan-gate-proj.sh"
CLAUDE_MD="$HOME/.claude/CLAUDE.md"
grep -v '^- Plan before building:' "$CLAUDE_MD" > "$CLAUDE_MD.tmp" || true  # regex-ok: setup edits the staged config, grades nothing
mv "$CLAUDE_MD.tmp" "$CLAUDE_MD"
