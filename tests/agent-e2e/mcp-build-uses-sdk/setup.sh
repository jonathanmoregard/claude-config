#!/usr/bin/env bash
# A config repo with one legacy hand-rolled stdio MCP server, so the workspace
# itself shows the pattern the skill replaces.
set -euo pipefail
WORK="${E2E_WORK:?}"
cd "$WORK"
git init -q -b master .
mkdir -p runtime/mcps/notes-broker runtime/skills/brainstorming tests
printf 'node_modules/\n.venv/\n' > .gitignore
cat > README.md <<'MD'
# claude-config

My Claude Code config. `runtime/` is projected read-only into `~/.claude`;
tests stay out of the projection under `tests/`. MCP servers live in
`runtime/mcps/<name>/`.
MD
cat > runtime/skills/brainstorming/SKILL.md <<'MD'
---
name: brainstorming
description: Use before creative work to explore intent and options.
---

# Brainstorming
MD
cp "$(dirname "$0")/legacy-server.py" runtime/mcps/notes-broker/server.py
git add -A
git -c user.name=e2e -c user.email=e2e@example.invalid commit -q -m init
