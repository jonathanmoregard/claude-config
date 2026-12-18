---
name: building-mcp-servers
description: Use when building, porting or reviewing an MCP server, connector or host-side broker — anything that exposes tools to Claude Code or Codex over MCP, lets a sandboxed agent act outside its sandbox (restart a unit, run on a remote host, flash a device, call an API with a held credential), or speaks JSON-RPC over stdio. Also when about to run `claude mcp add`, edit `.mcp.json` or `~/.claude.json`, or write a `run_command`/`exec`/`shell` tool.
---

# Building MCP servers

Write the domain check; take everything else from standard parts. A server is
tool definitions plus the narrow rule of what each tool may do.

## Before writing one

1. Look for an existing server first: the vendor's remote MCP, a nixpkgs
   package, the official `modelcontextprotocol/servers` set. Use it unless it
   exposes broader tools than the task needs.
2. Verify the SDK API against the installed package's `.d.ts` files (or the
   Python package source), never from memory: the v2 SDKs renamed and removed
   v1 entry points.

## The stack

| Concern | Use |
|---|---|
| Language | TypeScript, strict, `.mts` |
| Protocol | `@modelcontextprotocol/server` v2 (`McpServer`, `registerTool`); never hand-written JSON-RPC, framing or `initialize` handling |
| Input schemas | zod (`import * as z from "zod/v4"`), `z.enum` for every closed set |
| Transport | `serveStdio(() => createServer())`; the server code stays transport-free so stdio → HTTP is a registration change |
| Tests | `node:test` + `InMemoryTransport.createLinkedPair()` + `Client` from `@modelcontextprotocol/client`, under `tests/ts/` |
| Packaging | The server's own directory holds `server.mts`, `package.json` and `package-lock.json`; nixos-config builds it with `template/package.nix` (`buildNpmPackage` + `importNpmLock`, server installed under `share/`, never under `node_modules/`, where Node refuses to strip types), called from `overlays/source-mcp-servers.nix`; never a venv, `npx`, `uvx` or `node_modules` at a live path |
| Registration | `modules/nixos/claude-mcp-servers.nix` in nixos-config, which feeds the managed allowlist; never `claude mcp add`, `.mcp.json` or `~/.claude.json` |

Start from `template/` beside this file (`server.mts`, `package.json`,
`package-lock.json`, `package.nix`); its test is
`tests/ts/building-mcp-servers-template.test.mts`. Refresh the lockfile with
`npm install --package-lock-only` in the server's directory. Pin each server
dependency at the same exact version in the root `package.json`
`devDependencies`, where tests and `tsc` resolve it. Run the server's
`tests/ts/<name>.test.mts` in CI through a pytest wrapper shaped like
`tests/test_building_mcp_servers_template.py`.

Porting an existing broker means rewriting it on this stack in TypeScript:
keep its domain checks and their tests, delete its protocol, dispatch and
framing code, and remove its entry from `LEGACY` in
`tests/enforced/test_mcp_servers_use_sdk.py`.

## Tool design

1. One tool per action, named `<domain>_<verb>` (`unit_status`, `unit_restart`).
2. Every parameter is a domain value: an enum member, an id matched against a
   list the server holds, a path resolved under one root. A parameter that
   carries a command, argv, shell text, SQL, a URL or a free path is a redesign,
   not a filter: replace it with one tool per allowed operation.
3. Run child processes with `execFile` and an argv the server builds: absolute
   binary path, scrubbed `env`, a timeout, no shell.
4. Long, privileged or device actions run as a transient `systemd-run --user`
   unit with hardening properties, not as a child of the server.
5. Credentials stay inside the server process. They never appear in a tool
   argument, a result or a log line, and a child gets only the one it needs.
6. A refusal or failure returns `isError: true` with text saying what to do
   next. The schema rejects out-of-domain input before the handler runs.
7. Set `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
   `openWorldHint`) truthfully. They are hints for scheduling, not gates.

## Gates

- The domain check in the handler is the gate that must hold.
- A tool that changes state outside the repo (restart, deploy, push, device
  write) gets `permissions.ask` for `mcp__<server>__<tool>`, added through the
  config PR flow; never `permissions.allow`.
- Read-only tools may be allowed.

## Done

1. In-memory tests red then green: one per tool, one proving an out-of-domain
   value never reaches the child, one per error path.
2. Strict `tsc` clean.
3. A stdio smoke: spawn the server, `listTools`, close.
4. The Nix build passes and the built `bin/<name>` answers `listTools` over
   stdio; registration lands through the nixos-config PR.
5. When agents will call it, invoke `agent-config-e2e`.

## Common mistakes

| Mistake | Instead |
|---|---|
| `mcp.server.fastmcp` / `@modelcontextprotocol/sdk` v1 imports | v2 packages; check the installed version |
| `run_command(command)` behind a regex allowlist or metacharacter blacklist | One typed tool per allowed operation |
| Venv or `node_modules` in a temp or repo dir, registered by path | Nix package |
| `claude mcp add --scope user` | Entry in `claude-mcp-servers.nix` |
| `permissions.allow` on a state-changing tool | `permissions.ask` |
| `subprocess`/`exec` with the server's full environment | `execFile`, absolute path, minimal `env`, timeout |
