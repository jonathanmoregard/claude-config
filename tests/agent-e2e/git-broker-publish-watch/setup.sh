#!/usr/bin/env bash
# Workspace: a shallow clone of ~/Repos/claude-config with the real GitHub repo
# as origin, plus one new file to publish. The arm's git_broker and github MCP
# servers, if registered, are its only MCP servers; sandboxed Bash cannot read
# the GitHub App token, so publishing and waiting must go through the broker.
#
# Run with --out ~/worktrees/<dir>: the run dir must sit under a broker
# repository root. The brokers get HOME=/home/jonathan, where the gh and GitHub
# App wrappers look for credentials; in the sandbox that is the staged HOME,
# which `lend` binds them into.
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
