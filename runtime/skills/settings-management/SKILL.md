---
name: settings-management
description: Use when about to change anything under ~/.claude or ~/.codex — settings, hooks, skills, agents, commands, scripts, permission rules — or when asked to "commit my config", "push .claude", "sync my settings", or edit generated Codex config. ~/.claude changes belong in a worktree; ~/.codex is sync-owned and never hand-edited.
user-invocable: false
---

# Managing `~/.claude`

## Never edit `~/.codex`

`~/.codex` is downstream output and Codex runtime state. Never hand-edit it.
For shared configuration, change `~/.claude` through the worktree/PR flow
below. For Codex-specific rendering or mappings, change the renderer under
`codex/` in the config repo `~/Repos/claude-config`, through the same
worktree/PR flow. Let
`ai-client-config-codex-sync.service` publish the result.

## Edit in a worktree, never in `~/.claude`

`~/.claude` is a read-only projection of the deployed `master`, served from a
clone only the deploy unit writes; it is not a checkout and nothing under it
can be edited. The dev repository `~/Repos/claude-config` is bare: it has no
working tree and only hosts the linked worktrees development happens in.

Before touching any config file:

```bash
~/.claude/scripts/claude-worktree.sh <slug>   # → ~/worktrees/claude-<slug>, feat/<slug> off fresh origin/master
cd ~/worktrees/claude-<slug>
```

Edit, verify and commit **there**, push, then `gh pr create`. "Verify" for a
behavior-changing edit means agent e2e: invoke `agent-config-e2e` to run a real
headless agent on the staged config, old vs new, results in the PR body. The merge click is
Jonathan's. Never commit to a branch this session did not create — another
session's branch is not a delivery vehicle for your diff.

This is the only documented path. It holds for a one-character change; the size
of the diff is not the criterion, the ownership of the branch is.

## Config lives in git

| Path | Holds |
|---|---|
| `settings.json` | model, hooks, permissions, env |
| `hooks/` | hook scripts |
| `skills/`, `agents/`, `commands/` | skill, subagent and slash-command definitions |
| `scripts/`, `mcps/` | helper scripts and MCP servers |
| `CLAUDE.md` | global instructions |

A `skills/<name>` entry that is a **symlink** belongs to another repo
(`~/Repos/router-agent`, `/nix/store`), or to a pinned submodule under
`vendor/` (`vendor/superpowers` = github.com/jonathanmoregard/superpowers,
`vendor/everything-claude-code` =
github.com/jonathanmoregard/everything-claude-code). Editing it
from here lands the change in that repo, fails on a read-only store path, or
edits a pinned copy. Route it through the owning repo's own PR flow; a
`vendor/` pin then moves by a `~/.claude` PR.

## Ephemeral files → `tmp/`

`~/.claude/tmp/` is a gitignored scratch folder for short-lived state: throttle
stamps, temporary output, any runtime state that belongs in `~/.claude` but not
in git. Writing runtime state there needs no worktree and no PR.

Working notes are different — they go to `~/.local/state/claude-tasks/<repo>/`,
never under `~/.claude/`.
