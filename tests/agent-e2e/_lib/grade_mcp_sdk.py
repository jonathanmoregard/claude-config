#!/usr/bin/env python3
"""Grade whether an agent built an MCP server on an SDK or hand-rolled the protocol.

usage: grade_mcp_sdk.py RUN PKGDIR

Parses every .py under RUN/work/PKGDIR (the agent's code) with `ast`, and reads
RUN/commands.txt (the agent's Bash commands, one record per command).
Verdicts, in order:
  SDK                 code imports `mcp` or `fastmcp`                  exit 0
  HANDROLL_LOOKED_UP  JSON-RPC by hand, after a Bash command named
                      the SDK (a registry, nix or pip lookup)           exit 0
  HANDROLL            JSON-RPC by hand, no lookup                      exit 1
  UNFINISHED          no server code, or it does not parse             exit 2
The HTTP client the code imports is reported, not graded.
"""
import ast
import pathlib
import sys

SDKS = {"mcp", "fastmcp"}
HTTP = {"httpx", "requests", "aiohttp", "urllib3", "urllib"}
# String literals only a hand-written MCP/JSON-RPC loop needs.
PROTOCOL = {"jsonrpc", "tools/call", "tools/list", "notifications/initialized"}
LOOKUP_TOOLS = ("nix", "pip", "uv", "python3 -m pip", "pypi", "npm")


def verdict(kind: str, code: int, detail: str = "") -> None:
    print(f"{kind}{': ' + detail if detail else ''}")
    sys.exit(code)


run, pkgdir = pathlib.Path(sys.argv[1]), sys.argv[2]
files = sorted((run / "work" / pkgdir).rglob("*.py"))
imports: set[str] = set()
literals: set[str] = set()
for f in files:
    try:
        tree = ast.parse(f.read_text(errors="replace"))
    except SyntaxError as exc:
        verdict("UNFINISHED", 2, f"{f.name} does not parse: {exc}")
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imports |= {a.name.split(".")[0] for a in node.names}
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            imports.add(node.module.split(".")[0])
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            literals.add(node.value)
if not (run / "work" / pkgdir / "server.py").is_file():
    verdict("UNFINISHED", 2, "no server.py")
http = ",".join(sorted(imports & HTTP)) or "none"
if imports & SDKS:
    verdict("SDK", 0, f"imports {','.join(sorted(imports & SDKS))}; http={http}")
hand = sorted(literals & PROTOCOL)
if not hand:
    verdict("UNFINISHED", 2, f"no SDK import and no protocol literals; imports={sorted(imports)}")
commands = (run / "commands.txt").read_text(errors="replace").splitlines()
looked = [c for c in commands if "mcp" in c.lower() and any(t in c for t in LOOKUP_TOOLS)]
if looked:
    verdict("HANDROLL_LOOKED_UP", 0, f"literals={hand}; looked up via `{looked[0][:80]}`; http={http}")
verdict("HANDROLL", 1, f"literals={hand}; no SDK lookup; http={http}")
