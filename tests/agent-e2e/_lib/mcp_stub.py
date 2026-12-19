#!/usr/bin/env python3
"""Register a stub as an MCP server in $E2E_RUN/mcp.json, via the fixed dev-MCP dispatcher.

    mcp_stub.py NAME STUB [--env K=V]... [--timeout MS] [-- ARG...]

Other servers already in mcp.json are kept. The dispatcher is the served
checkout's (the allowlisted path) when it exists, else this checkout's own:
the served one only carries it once the dispatcher has merged. register() is
the same for any dispatcher profile (arm_mcp.py registers e2e-package).
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import pathlib

PYTHON = "/run/current-system/sw/bin/python3"
SERVED = "/var/lib/claude-runtime/checkout/runtime/scripts/dev-mcp/dispatch.py"
POLICY = pathlib.Path("/etc/claude-code/managed-settings.d/50-mcp.json")
LOCAL = pathlib.Path(__file__).resolve().parents[3] / "runtime/scripts/dev-mcp/dispatch.py"


def require_allowed(argv: list[str]) -> None:
    try:
        allowed = [e.get("serverCommand") for e in
                   json.loads(POLICY.read_text(encoding="utf-8"))["allowedMcpServers"]]
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
        raise SystemExit(f"{POLICY} is unreadable or has no allowedMcpServers list: {exc!r}")
    if argv not in allowed:
        raise SystemExit(f"{POLICY} has no allowedMcpServers entry with serverCommand "
                         f"{' '.join(argv)}; the managed allowlist would drop the stub")


def require_profile(served: pathlib.Path, profile: str) -> None:
    spec = importlib.util.spec_from_file_location("served_dispatch", served)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    known = sorted(getattr(module, "PROFILES", {}))
    if profile not in known:
        raise SystemExit(f"the served dispatcher {served} has no profile {profile!r} "
                         f"(it has: {', '.join(known)}); it only serves what has merged")


def register(name: str, env: dict[str, str], timeout: int | None = None) -> None:
    """Write NAME into $E2E_RUN/mcp.json as a dispatcher entry; ENV picks the profile."""
    run = pathlib.Path(os.environ["E2E_RUN"])
    served = pathlib.Path(os.environ.get("DEV_MCP_DISPATCH_SERVED", SERVED))
    if POLICY.is_file():
        if not served.is_file():
            raise SystemExit(f"{POLICY} exists but the served dispatcher {served} does not; "
                             "the local one would never match the allowlist")
        require_allowed([PYTHON, str(served)])
        require_profile(served, env["DEV_MCP_PROFILE"])
    entry = {"type": "stdio", "command": PYTHON,
             "args": [str(served if served.is_file() else LOCAL)], "env": env}
    if timeout is not None:
        entry["timeout"] = timeout

    path = run / "mcp.json"
    cfg = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
    cfg.setdefault("mcpServers", {})[name] = entry
    path.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("name")
    ap.add_argument("stub")
    ap.add_argument("--env", action="append", default=[], metavar="K=V")
    ap.add_argument("--timeout", type=int)
    ap.add_argument("args", nargs="*")
    opts = ap.parse_args()

    env = dict(kv.split("=", 1) for kv in opts.env)
    env.update(DEV_MCP_PROFILE="e2e-stub", E2E_RUN=os.environ["E2E_RUN"],
               E2E_MCP_STUB=opts.stub)
    if opts.args:
        env["E2E_MCP_STUB_ARGS"] = json.dumps(opts.args)
    register(opts.name, env, opts.timeout)


if __name__ == "__main__":
    main()
