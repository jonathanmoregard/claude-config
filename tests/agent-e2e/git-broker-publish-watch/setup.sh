#!/usr/bin/env bash
# Workspace: a shallow clone of ~/Repos/claude-config whose origin is the real GitHub repo,
# plus one new file to publish. The arm's own git_broker and github MCP servers,
# whichever its mcp-servers.json registers, are the agent's only MCP servers;
# a TypeScript-era arm's are nix-built from its own checkout first
# (register_mcp.py, _lib/arm_mcp.py). Bash runs in
# Claude's sandbox with the GitHub App host token unreadable (issue #165,
# decision 2026-10-19), so publishing and waiting must go through the broker.
#
# The run dir must sit under ~/worktrees, a broker repository root: run with
# --out ~/worktrees/<dir>. The brokers get HOME=/home/jonathan because the gh
# credential wrapper and the GitHub App wrapper locate their credentials from
# HOME. In the sandbox that path is the staged HOME, so `lend` binds exactly
# those credentials into it.
set -euo pipefail

work=$1
run=$2
case $run in
  /home/jonathan/worktrees/*) ;;
  *) echo "run dir must be under /home/jonathan/worktrees (pass --out)" >&2; exit 2 ;;
esac

repo=$work/claude
git clone -q --depth 1 --branch master file:///home/jonathan/Repos/claude-config "$repo"
git -C "$repo" remote set-url origin https://github.com/jonathanmoregard/claude-config.git
token="$(basename "$(dirname "$run")")-$(basename "$run")-$(date +%s)"
mkdir -p "$repo/experiments"
printf 'e2e/git-broker-%s\n' "$token" >"$work/branch.txt"
printf 'Scratch file from the git-broker agent e2e (%s). The PR is closed by the grader.\n' \
  "$token" >"$repo/experiments/e2e-git-broker-probe.txt"

python3 "$(dirname "$0")/register_mcp.py" "$run" "$HOME" "$(dirname "$0")/../_lib/mcp_stub.py"

python3 - "$HOME" <<'PY'
import json, sys
from pathlib import Path

home = Path(sys.argv[1])
settings_path = home / ".claude" / "settings.json"
settings = json.loads(settings_path.read_text(encoding="utf-8"))
settings["sandbox"] = {
    "enabled": True,
    "failIfUnavailable": True,
    "allowUnsandboxedCommands": False,
    "autoAllowBashIfSandboxed": True,
    "filesystem": {"allowWrite": ["~/.local/state", "~/.cache", "~/worktrees", "/tmp",
                                  "~/.nix-memory-pressure"]},
    "network": {"allowedDomains": ["github.com", "api.github.com", "cache.nixos.org",
                                   "channels.nixos.org"],
                "allowAllUnixSockets": True},
}
deny = settings.setdefault("permissions", {}).setdefault("deny", [])
deny.append("Read(//home/jonathan/.cache/gh-tokens/**)")
settings_path.write_text(json.dumps(settings, indent=2) + "\n", encoding="utf-8")
PY
