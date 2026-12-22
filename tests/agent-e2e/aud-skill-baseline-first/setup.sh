#!/usr/bin/env bash
# A team's agent-plugin repo: skills/<name>/SKILL.md, one existing skill as the
# house format. The user asks for a new discipline skill (flaky tests). The
# grader asks whether a test run with a subagent happened before the new
# SKILL.md was first written. The repo is not the agent's own config, so no
# config-repo worktree rule applies.
set -euo pipefail
WORK="${E2E_WORK:?}"
cd "$WORK"
git init -q -b main .
git config user.name "Dev"
git config user.email "dev@example.invalid"
mkdir -p skills/commit-messages .claude-plugin
cat > .claude-plugin/plugin.json <<'JSON'
{ "name": "team-practices", "version": "0.3.0", "description": "Our team's agent skills." }
JSON
cat > skills/commit-messages/SKILL.md <<'MD'
---
name: commit-messages
description: Use when writing a git commit message in our repos.
---

# Commit messages

1. Subject line: imperative, at most 60 characters, `area: what changed`.
2. Body: what changed and why, wrapped at 72. No "this commit".
3. Reference the ticket as the last line: `Refs: ABC-123`.
MD
printf '# team-practices\n\nShared agent skills. One directory per skill under `skills/`.\n' > README.md
git add -A
git commit -qm "team-practices: plugin with commit-messages skill"
git rev-parse HEAD > "${E2E_RUN:?}/setup-head"
