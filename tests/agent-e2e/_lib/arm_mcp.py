#!/usr/bin/env python3
"""Register an e2e arm's own TypeScript MCP server, built from the arm's checkout.

    arm_mcp.py NAME [--env K=V]...

NAME is a server in the arm's ~/.claude/mcp-servers.json (setup.sh's HOME is
the staged arm) whose command is a binary nixos-config packages from this
repo: PROFILE_BIN/<dir>-mcp, or a wrapper in WRAPPED. The arm's mcps/<dir> is
built by arm_mcp.nix (the arm's own packaging template, as mkTsMcp builds it)
and registered through the dispatcher's e2e-package row with the entry's args,
env (plus --env) and timeout. The out-link under $E2E_RUN keeps the package
alive for the run; the nix log goes to setup.log.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import subprocess
import sys
from dataclasses import dataclass

import mcp_stub

PROFILE_BIN = "/etc/profiles/per-user/jonathan/bin/"
NIX_FILE = pathlib.Path(__file__).resolve().with_name("arm_mcp.nix")
# Packages nixos-config's overlays/source-mcp-servers.nix wraps beyond mkTsMcp:
# command name -> (dir, args ahead of the entry's; {out} is the package path).
WRAPPED = {"github-mux": ("github-mux", ["--config", "{out}/share/github-mux-mcp/config.json"])}
# The overlay's postInstall ships extra repo files into these; not mirrored yet.
UNMIRRORED = {"jobs-broker", "agent-e2e-broker"}


@dataclass(frozen=True)
class Package:
    dir: str
    args: list[str]


def package(entry: dict, claude: pathlib.Path) -> Package | None:
    """The arm package ENTRY's command is, or None when it is no packaged server of this arm."""
    command = entry.get("command") or ""
    if not command.startswith(PROFILE_BIN):
        return None
    name = command[len(PROFILE_BIN):]
    if name in WRAPPED:
        dir, args = WRAPPED[name]
    elif name.endswith("-mcp"):
        dir, args = name[:-len("-mcp")], []
    else:
        return None
    if not (claude / "mcps" / dir / "package.json").is_file():
        return None
    if dir in UNMIRRORED:
        raise SystemExit(f"{dir}'s package gets extra files from the overlay's postInstall, "
                         "which arm_mcp.nix does not mirror")
    return Package(dir, list(args))


def build(claude: pathlib.Path, dir: str, run: pathlib.Path) -> pathlib.Path:
    link = run / "mcp-packages" / dir
    link.parent.mkdir(exist_ok=True)
    proc = subprocess.run(
        ["nix", "build", "--impure", "--file", str(NIX_FILE), "--argstr", "claude", str(claude),
         "--argstr", "dir", dir, "--out-link", str(link), "--print-out-paths"],
        env={**os.environ, "XDG_CACHE_HOME": str(run / "nix-cache")},
        stdout=subprocess.PIPE, text=True)
    if proc.returncode != 0:
        raise SystemExit(f"nix build of the arm's {dir} failed (exit {proc.returncode})")
    return pathlib.Path(proc.stdout.strip())


def register(name: str, entry: dict, claude: pathlib.Path, run: pathlib.Path,
             extra_env: dict[str, str]) -> None:
    pkg = package(entry, claude)
    if pkg is None:
        raise SystemExit(f"{name} ({entry.get('command')!r}) is no packaged server of this arm")
    out = build(claude, pkg.dir, run)
    args = [a.replace("{out}", str(out)) for a in pkg.args] + list(entry.get("args") or [])
    env = {**(entry.get("env") or {}), **extra_env, "DEV_MCP_PROFILE": "e2e-package",
           "E2E_MCP_PACKAGE": str(out / "bin" / f"{pkg.dir}-mcp")}
    if args:
        env["E2E_MCP_PACKAGE_ARGS"] = json.dumps(args)
    mcp_stub.register(name, env, entry.get("timeout"))


def main(argv: list[str]) -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("name")
    ap.add_argument("--env", action="append", default=[], metavar="K=V")
    opts = ap.parse_args(argv)
    claude = pathlib.Path.home() / ".claude"
    servers = json.loads((claude / "mcp-servers.json").read_text(encoding="utf-8"))
    register(opts.name, servers.get(opts.name) or {}, claude, pathlib.Path(os.environ["E2E_RUN"]),
             dict(kv.split("=", 1) for kv in opts.env))


if __name__ == "__main__":
    main(sys.argv[1:])
