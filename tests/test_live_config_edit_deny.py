"""Agent file tools cannot write the live config surface: permissions.deny says so.

~/.claude is a read-only projection of runtime/ and the harness reads it live;
~/.codex is generated and Codex-owned. Edits go through a claude-config
worktree and a PR. The projected trees are also read-only bind mounts, but
settings.json is an ordinary writable file, and keybindings.json, commands/
and vendor/ are not covered by any mount, so the deny rules are the gate.
Claude Code applies Edit(...) rules to every file-editing tool (Write,
MultiEdit, NotebookEdit).

Matching is modelled gitignore-style: `**` spans directories, `*` does not.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

SETTINGS = Path(__file__).resolve().parents[1] / "runtime" / "settings.json"
EDIT_RULE = re.compile(r"^Edit\((.*)\)$")


def _edit_denies() -> list[re.Pattern[str]]:
    deny = json.loads(SETTINGS.read_text(encoding="utf-8"))["permissions"]["deny"]
    out = []
    for rule in deny:
        m = EDIT_RULE.match(rule)
        if not m:
            continue
        glob = m.group(1)
        body = re.escape(glob).replace(r"\*\*", "\0").replace(r"\*", "[^/]*").replace("\0", ".*")
        out.append(re.compile(f"^{body}$"))
    return out


def denied(path: str) -> bool:
    return any(p.match(path) for p in _edit_denies())


LIVE_CONFIG = [
    "~/.claude/settings.json",
    "~/.claude/settings-patch.json",
    "~/.claude/keybindings.json",
    "~/.claude/mcp-servers.json",
    "~/.claude/CLAUDE.md",
    "~/.claude/hooks/some-hook.py",
    "~/.claude/skills/some-skill/SKILL.md",
    "~/.claude/agents/some-agent.md",
    "~/.claude/commands/some-command.md",
    "~/.claude/scripts/some-script.sh",
    "~/.claude/mcps/git-broker/server.mts",
    "~/.claude/templates/some-template.md",
    "~/.claude/bin/some-bin",
    "~/.claude/vendor/superpowers/skills/brainstorming/SKILL.md",
    "~/.claude/vendor/superpowers/.claude-plugin/plugin.json",
    "~/.codex/config.toml",
    "~/.codex/AGENTS.md",
    "~/.codex/skills/x/SKILL.md",
    "~/.codex/auth.json",
]

STAYS_WRITABLE = [
    "~/.claude/tmp/scratch.txt",
    "~/.claude/projects/-home-jonathan/memory/note.md",
    "~/.claude/homunculus/instincts/x.md",
    "~/.claude/reflections/sessions/abc/manifest.json",
    "~/.claude/logs/review-agent.log",
    "~/worktrees/claude-x/runtime/skills/some-skill/SKILL.md",
    "~/worktrees/claude-x/runtime/settings.json",
    "~/worktrees/claude-x/codex/scripts/render_codex.py",
    "~/.codexlike/config.toml",
    "~/Repos/project/.claude/settings.json",
]


@pytest.mark.parametrize("path", LIVE_CONFIG)
def test_live_config_is_denied_to_file_tools(path: str) -> None:
    assert denied(path), path


@pytest.mark.parametrize("path", STAYS_WRITABLE)
def test_runtime_state_and_worktrees_stay_writable(path: str) -> None:
    assert not denied(path), path
