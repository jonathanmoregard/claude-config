#!/usr/bin/env python3
"""Register the arm's github and git_broker MCP servers for the scenario.

    register_mcp.py RUN HOME

The managed MCP allowlist matches exact argv, so on a host with
/etc/claude-code/mcp-servers.json each entry must be that file's, verbatim.

HOME is the staged dir setup.sh can read the arm's mcp-servers.json from. The
servers are spawned inside the sandbox, so a path an arm's entry names under
~/.claude is rewritten to the agent's HOME, E2E_HOME (under bwrap the real
HOME's path, where the staged dir is mounted; RUN/home itself is hidden
there). The packaged binaries the entries run now name no such path.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

LIVE_HOME = "/home/jonathan"
POLICY_SERVERS = Path("/etc/claude-code/mcp-servers.json")
SERVERS = ("github", "git_broker")


def arm_path(arg: str, home: Path) -> str:
    live = f"{LIVE_HOME}/.claude/"
    return str(home / ".claude" / arg[len(live):]) if arg.startswith(live) else arg


def served_entry(name: str, arm_servers: dict, home: Path,
                 policy_file: Path | None = None) -> dict | None:
    if name not in arm_servers:
        return None
    policy_file = POLICY_SERVERS if policy_file is None else policy_file
    if policy_file.is_file():
        cfg = json.loads(policy_file.read_text(encoding="utf-8")).get(name)
        if cfg is None:
            print(f"{policy_file} has no {name} entry, so the allowlist would drop "
                  f"the arm's {name} server", file=sys.stderr)
            sys.exit(2)
    else:
        cfg = dict(arm_servers[name])
        cfg["command"] = arm_path(cfg.get("command", ""), home)
        cfg["args"] = [arm_path(arg, home) for arg in cfg.get("args", [])]
    cfg = dict(cfg)
    # HOME is the live path, where the scenario's `lend` puts the credentials
    # under bwrap.
    cfg["env"] = {**(cfg.get("env") or {}), "HOME": LIVE_HOME}
    return cfg


def main(run: Path, home: Path) -> None:
    servers = json.loads((home / ".claude" / "mcp-servers.json").read_text(encoding="utf-8"))
    home = Path(os.environ.get("E2E_HOME") or home)
    entries = {name: entry for name in SERVERS
               if (entry := served_entry(name, servers, home)) is not None}
    if entries:
        (run / "mcp.json").write_text(json.dumps({"mcpServers": entries}), encoding="utf-8")


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
