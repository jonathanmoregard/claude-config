// node --test tests/ts/klaffat-app-runner.test.mts
//
// Security contract of the Klaffat app-runner MCP: policy and request schemas,
// linked-worktree proof, private run state, the fixed transient-unit argv,
// lifecycle transitions under cross-process locks, redaction, the loopback-only
// http_get, process cancellation, the in-unit helpers, and the MCP surface.
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  PATH_KEYS, POLICY_KEYS, READY_MARKER, RUNNER_DIR,
  awaitStatus, buildStartArgv, createServer, currentRealState, httpGet, httpOutput, loadPolicy, logsRun,
  newInFlight, newRunId, onCancelled, parseJson, readRealOwner, readState, redactOutput, runArgv, safeOutput, shippedHelperOwnerOk,
  startRun, statusRun, stopRun, validateRequest, validateSpec, validateWorktree, writeState,
  type HttpResult, type Policy, type RunResult, type RunState, type Runner,
} from "../../runtime/mcps/klaffat-app-runner/server.mts";
import { prepareHome, prepareRuntimeParent } from "../../runtime/mcps/klaffat-app-runner/sandbox_exec.mts";

const HERE = new URL("../../runtime/mcps/klaffat-app-runner/", import.meta.url).pathname.replace(/\/$/, "");
const HOLD = join(HERE, "hold.mts");
const SANDBOX_EXEC = join(HERE, "sandbox_exec.mts");
const E2E_DEPS = join(HERE, "e2e_deps.mts");
const ROOT = new URL("../../", import.meta.url).pathname;
const UID = process.getuid?.() ?? -1;
const FIRST = "20261005T130000Z-0123456789abcdef";
const SECOND = "20261005T130001Z-fedcba9876543210";
const ORIGIN = "https://github.com/example/klaffat.git";
/** The marker the server writes over a secret, built here so this file holds no literal marker. */
const red = (kind: string): string => `[REDACTED:${kind}]`;

function which(name: string): string {
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    const candidate = join(dir, name);
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* next */ }
  }
  throw new Error(`${name} is required on PATH for these tests`);
}
const FLOCK = which("flock");
const PATH_ONLY = { PATH: process.env["PATH"] ?? "" };

const dirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "klaffat-app-runner-"));
  dirs.push(dir);
  return dir;
}

function validPolicy(): Record<string, unknown> {
  return {
    version: 1,
    worktreeRoot: "/home/jonathan/worktrees",
    klaffatPrimary: "/home/jonathan/Repos/klaffat",
    allowedOrigins: ["git@github.com:klaffat/klaffat.git", "https://github.com/klaffat/klaffat.git"],
    stateRoot: "/home/jonathan/.local/state/klaffat-app-runner",
    nixExecutable: "/run/current-system/sw/bin/nix",
    bashExecutable: "/run/current-system/sw/bin/bash",
    flockExecutable: "/run/current-system/sw/bin/flock",
    systemdRunExecutable: "/run/current-system/sw/bin/systemd-run",
    systemctlExecutable: "/run/current-system/sw/bin/systemctl",
    journalctlExecutable: "/run/current-system/sw/bin/journalctl",
    realCalendarExecutable: "/run/current-system/sw/bin/klaffat-local-google",
    userBusSocket: "%t/bus",
    unitPrefix: "klaffat-app-runner",
    commandTimeoutMs: 30000,
    realStartTimeoutMs: 1800000,
    maxLogLines: 1000,
    maxOutputChars: 60000,
  };
}
const load = (policy: Record<string, unknown>): Policy => loadPolicy({ appRunner: policy });

/** A policy rooted in `base`, with the real flock so lifecycle locks work. */
function basePolicy(base: string, extra: Record<string, unknown> = {}): Policy {
  return load({
    ...validPolicy(),
    worktreeRoot: join(base, "worktrees"),
    klaffatPrimary: join(base, "Repos", "klaffat"),
    allowedOrigins: [ORIGIN],
    stateRoot: join(base, "state"),
    flockExecutable: FLOCK,
    ...extra,
  });
}

/** A linked worktree of a fake Klaffat primary, as `git worktree add` lays it out. */
function linkedWorktree(base: string, name = "klaffat-topic", origin = ORIGIN): {
  primary: string; root: string; worktree: string; common: string; gitdir: string;
} {
  const primary = join(base, "Repos", "klaffat");
  const root = join(base, "worktrees");
  const worktree = join(root, name);
  const common = join(primary, ".git");
  const gitdir = join(common, "worktrees", name);
  mkdirSync(gitdir, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, ".git"), `gitdir: ${gitdir}\n`);
  writeFileSync(join(gitdir, "commondir"), "../..\n");
  writeFileSync(join(gitdir, "gitdir"), `${join(worktree, ".git")}\n`);
  writeFileSync(join(common, "config"), `[remote "origin"]\n\turl = ${origin}\n`);
  return { primary, root, worktree, common, gitdir };
}

function runnerScripts(worktree: string): void {
  const scripts = join(worktree, "scripts");
  mkdirSync(scripts, { recursive: true });
  for (const name of ["e2e-run", "export-claude-design.sh"]) {
    writeFileSync(join(scripts, name), "#!/bin/sh\nexit 0\n");
    chmodSync(join(scripts, name), 0o700);
  }
  mkdirSync(join(worktree, "tests", "e2e", "tests"), { recursive: true });
  writeFileSync(join(worktree, "tests", "e2e", "tests", "calendar.spec.ts"), "// fixture\n");
}

function runState(policy: Policy, worktree: string, overrides: Partial<RunState> = {}): RunState {
  const mode = overrides.mode ?? "app";
  return {
    version: 1,
    run_id: FIRST,
    mode,
    worktree_path: worktree,
    unit_name: mode === "real_calendar" ? null : `${policy.unitPrefix}-${overrides.run_id ?? FIRST}`,
    created_at: "2026-10-05T13:00:00Z",
    phase: "accepted",
    exit_code: null,
    url: null,
    artifact_path: null,
    ...overrides,
  };
}

const mode = (path: string): number => statSync(path).mode & 0o7777;
const SHOW_RUNNING = "LoadState=loaded\nActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\n";

class FakeRunner {
  readonly calls: Array<{ argv: string[]; env: Record<string, string>; timeoutMs: number }> = [];
  private readonly responses: RunResult[];
  constructor(...responses: RunResult[]) { this.responses = responses; }
  readonly run: Runner = async (argv, env, timeoutMs) => {
    this.calls.push({ argv: [...argv], env: { ...env }, timeoutMs });
    const next = this.responses.shift();
    if (next === undefined) throw new Error(`unexpected runner call: ${argv.join(" ")}`);
    return next;
  };
}

// ---------------------------------------------------------------- assets

test("asset: server, policy and helpers are TypeScript; no Python remains", () => {
  for (const name of ["server.mts", "config.json", "hold.mts", "sandbox_exec.mts", "e2e_deps.mts", "package.json", "package-lock.json"]) {
    assert.ok(existsSync(join(HERE, name)), `missing ${name}`);
  }
  assert.deepEqual(readdirSync(HERE).filter((n) => n.endsWith(".py")), []);
  for (const name of ["server.mts", "hold.mts", "sandbox_exec.mts", "e2e_deps.mts"]) {
    const source = readFileSync(join(HERE, name), "utf8");
    assert.doesNotMatch(source, /shell:\s*true/, name);
    assert.doesNotMatch(source, /import\s*\{[^}]*\b(?:exec|execSync)\b[^}]*\}\s*from\s*"node:child_process"/, name);
    assert.doesNotMatch(source, /jsonrpc/, name);
  }
});

test("asset: the shipped config.json is a valid policy", () => {
  const policy = loadPolicy(parseJson(readFileSync(join(HERE, "config.json"), "utf8")));
  assert.equal(policy.unitPrefix, "klaffat-app-runner");
  assert.equal(policy.userBusSocket, `/run/user/${UID}/bus`);
});

test("asset: the server's dependency pins equal the root versions these tests resolve", () => {
  const pkg = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")) as { name: string; private: boolean; dependencies: Record<string, string> };
  assert.equal(pkg.name, "klaffat-app-runner-mcp");
  assert.equal(pkg.private, true);
  const root = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { devDependencies: Record<string, string> }).devDependencies;
  assert.deepEqual(Object.fromEntries(Object.keys(pkg.dependencies).map((k) => [k, root[k]])), pkg.dependencies);
});

test("asset: the shared manifest registers the host server without a bootstrap", () => {
  const servers = JSON.parse(readFileSync(join(ROOT, "runtime", "mcp-servers.json"), "utf8")) as Record<string, Record<string, unknown>>;
  const config = servers["klaffat-app-runner"];
  assert.ok(config, "klaffat-app-runner is not in mcp-servers.json");
  assert.equal(config["type"], "stdio");
  assert.equal(config["timeout"], 1900000);
  const serialized = JSON.stringify(config);
  for (const bootstrap of ["uvx", "pip", "npx", "nix develop", "curl", "wget"]) assert.ok(!serialized.includes(bootstrap), bootstrap);
});

test("asset: shared permissions allow the structured runner without a shell escape", () => {
  const settings = JSON.parse(readFileSync(join(ROOT, "runtime", "settings.json"), "utf8")) as { permissions: { allow: string[] } };
  assert.ok(settings.permissions.allow.includes("mcp__klaffat-app-runner__*"));
  assert.ok(!settings.permissions.allow.includes("mcp__klaffat-app-runner__exec"));
});

test("asset: the host scenario hands the agent only the staged runner", () => {
  const setup = readFileSync(join(ROOT, "tests", "agent-e2e", "klaffat-app-runner-host-smoke", "setup.sh"), "utf8");
  assert.ok(setup.includes("$HOME/.claude/mcps/klaffat-app-runner"));
  assert.ok(setup.includes("_lib/mcp_stub.py"));
});

// ---------------------------------------------------------------- tool surface

async function connect(configPath: string): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer({ configPath }).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  closers.push(() => client.close());
  return client;
}

test("tool surface: one narrow structured tool with the old schema", async () => {
  const client = await connect(join(HERE, "config.json"));
  assert.deepEqual(client.getServerVersion(), { name: "klaffat-app-runner", version: "1.0.0" });
  assert.deepEqual(client.getServerCapabilities()?.tools, { listChanged: false });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ["klaffat_app"]);
  const tool = tools[0]!;
  for (const term of ["start", "mode", "worktree_path", "run_id", "spec"]) assert.ok(tool.description?.includes(term), term);
  const schema = tool.inputSchema as unknown as { required: string[]; additionalProperties: boolean; properties: Record<string, Record<string, unknown>> };
  assert.deepEqual(schema.required, ["operation"]);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties["operation"]?.["enum"], ["start", "status", "logs", "http_get", "stop", "current"]);
  assert.deepEqual(schema.properties["mode"]?.["enum"], ["app", "e2e", "claude_design_export", "real_calendar"]);
  assert.deepEqual(Object.keys(schema.properties), ["operation", "mode", "worktree_path", "spec", "run_id", "wait_s", "path", "tail_lines"]);
  const bounds = (name: string): unknown[] => ["type", "minimum", "maximum"].map((k) => schema.properties[name]?.[k]);
  assert.deepEqual(bounds("wait_s"), ["integer", 0, 600]);
  assert.deepEqual(bounds("tail_lines"), ["integer", 1, 1000]);
  for (const field of ["command", "args", "argv", "env", "port", "executable", "output_path", "unit"]) assert.ok(!(field in schema.properties), field);
  for (const [name, field] of Object.entries(schema.properties)) assert.equal(typeof field["description"], "string", name);
});

test("tool surface: out-of-schema arguments are refused before any policy or process", async () => {
  // A config path that does not exist: anything past the schema would report it.
  const client = await connect(join(temp(), "missing.json"));
  for (const args of [
    {}, { operation: "exec", command: "id" }, { operation: "status", run_id: FIRST, env: { A: "B" } },
    { operation: "status", run_id: FIRST, wait_s: 601 }, { operation: "logs", run_id: FIRST, tail_lines: 0 },
    { operation: "start", mode: "shell", worktree_path: "/tmp/x" },
  ]) {
    const res = await client.callTool({ name: "klaffat_app", arguments: args });
    assert.equal(res.isError, true, JSON.stringify(args));
    assert.doesNotMatch(JSON.stringify(res.content), /config/, JSON.stringify(args));
  }
});

test("tool surface: a handler refusal is ERROR: text with isError", async () => {
  const client = await connect(join(temp(), "missing.json"));
  const res = await client.callTool({ name: "klaffat_app", arguments: { operation: "current" } });
  assert.equal(res.isError, true);
  assert.deepEqual(res.content, [{ type: "text", text: "ERROR: app-runner config is missing, unreadable, or malformed" }]);
});

// ---------------------------------------------------------------- policy schema

test("policy: exact and normalized", () => {
  const loaded = load(validPolicy());
  assert.equal(loaded.version, 1);
  assert.equal(loaded.worktreeRoot, "/home/jonathan/worktrees");
  assert.deepEqual(loaded.allowedOrigins, validPolicy()["allowedOrigins"]);
  assert.equal(loaded.userBusSocket, `/run/user/${UID}/bus`);
  assert.equal(load({ ...validPolicy(), stateRoot: "/a//b/./c/../state/" }).stateRoot, "/a/b/state");
});

test("policy: missing and unknown keys are rejected", () => {
  const missing = validPolicy();
  delete missing["stateRoot"];
  assert.throws(() => load(missing), /stateRoot/);
  assert.throws(() => load({ ...validPolicy(), futureUnsafeDefault: true }), /unknown/);
  assert.throws(() => loadPolicy({ appRunner: validPolicy(), extra: {} }), /exactly appRunner/);
  assert.throws(() => loadPolicy([validPolicy()]), /exactly appRunner/);
});

test("policy: declares no git or python executable", () => {
  // Worktree validation reads git metadata files directly and never invokes
  // git; the in-unit helpers run on this server's own node.
  for (const key of ["gitExecutable", "pythonExecutable"]) {
    assert.ok(!POLICY_KEYS.has(key), key);
    assert.ok(!(PATH_KEYS as readonly string[]).includes(key), key);
    assert.throws(() => load({ ...validPolicy(), [key]: "/run/current-system/sw/bin/x" }), new RegExp(key));
  }
});

test("policy: version is exactly the integer 1", () => {
  for (const version of [true, 0, 2, "1", 1.5]) assert.throws(() => load({ ...validPolicy(), version }), /version/, String(version));
  const text = JSON.stringify({ appRunner: validPolicy() }).replace('"version":1', '"version":1.0');
  assert.throws(() => loadPolicy(parseJson(text)), /version/);
});

test("policy: paths must be absolute and origins a non-empty unique list", () => {
  for (const key of PATH_KEYS) assert.throws(() => load({ ...validPolicy(), [key]: "relative/path" }), new RegExp(key), key);
  for (const key of PATH_KEYS) assert.throws(() => load({ ...validPolicy(), [key]: "" }), new RegExp(key), key);
  for (const origins of [[], ["same", "same"], [""], "not-a-list", [1]]) {
    assert.throws(() => load({ ...validPolicy(), allowedOrigins: origins }), /allowedOrigins/, JSON.stringify(origins));
  }
});

test("policy: numeric and unit bounds are strict", () => {
  const cases: Record<string, unknown[]> = {
    commandTimeoutMs: [true, "30000", 0, 3600001, 1.5],
    realStartTimeoutMs: [true, "1800000", 0, 3600001],
    maxLogLines: [true, "1000", 0, 1001],
    maxOutputChars: [true, "60000", 0, 60001],
    unitPrefix: ["", "UPPER", "bad/name", "x".repeat(65), "-lead"],
  };
  for (const [key, values] of Object.entries(cases)) {
    for (const value of values) assert.throws(() => load({ ...validPolicy(), [key]: value }), new RegExp(key), `${key}=${String(value)}`);
  }
  const text = JSON.stringify({ appRunner: validPolicy() }).replace('"maxLogLines":1000', '"maxLogLines":1e3');
  assert.throws(() => loadPolicy(parseJson(text)), /maxLogLines/);
});

test("policy: the runtime token uses the process uid, not the environment", () => {
  const saved = process.env["XDG_RUNTIME_DIR"];
  process.env["XDG_RUNTIME_DIR"] = "/tmp/attacker";
  try {
    assert.equal(load({ ...validPolicy(), userBusSocket: "%t/bus" }).userBusSocket, `/run/user/${UID}/bus`);
  } finally {
    if (saved === undefined) delete process.env["XDG_RUNTIME_DIR"]; else process.env["XDG_RUNTIME_DIR"] = saved;
  }
});

// ---------------------------------------------------------------- request schema

const policy0 = (): Policy => load(validPolicy());

test("request: start requires a mode and an absolute worktree", () => {
  const request = validateRequest({ operation: "start", mode: "app", worktree_path: "/home/jonathan/worktrees/klaffat-topic" }, policy0());
  assert.deepEqual(request, { operation: "start", mode: "app", worktree_path: "/home/jonathan/worktrees/klaffat-topic" });
  assert.equal(validateRequest({ operation: "start", mode: "app", worktree_path: "/a/./b/../klaffat-x" }, policy0()).worktree_path, "/a/klaffat-x");
  for (const bad of [
    { operation: "start", worktree_path: "/tmp/klaffat-x" },
    { operation: "start", mode: "app" },
    { operation: "start", mode: "shell", worktree_path: "/tmp/x" },
    { operation: "start", mode: "app", worktree_path: "relative" },
    { operation: "start", mode: "app", worktree_path: "" },
    { operation: "start", mode: "app", worktree_path: "/a\0b" },
    { operation: "start", mode: "app", worktree_path: `/${"x".repeat(4096)}` },
  ]) assert.throws(() => validateRequest(bad, policy0()), Error, JSON.stringify(bad).slice(0, 80));
});

test("request: spec is optional and only for e2e", () => {
  const worktree_path = "/home/jonathan/worktrees/klaffat-topic";
  assert.equal(validateRequest({ operation: "start", mode: "e2e", worktree_path, spec: "tests/e2e/tests/calendar.spec.ts" }, policy0()).spec, "tests/e2e/tests/calendar.spec.ts");
  assert.throws(() => validateRequest({ operation: "start", mode: "app", worktree_path, spec: "tests/e2e/tests/calendar.spec.ts" }, policy0()), /only for e2e/);
  for (const spec of ["", true, "x".repeat(513), "a\0b"]) {
    assert.throws(() => validateRequest({ operation: "start", mode: "e2e", worktree_path, spec }, policy0()), /spec must be/, String(spec).slice(0, 20));
  }
});

test("request: status and stop accept only a canonical run_id", () => {
  for (const operation of ["status", "stop"]) {
    assert.equal(validateRequest({ operation, run_id: FIRST }, policy0()).run_id, FIRST);
    for (const run_id of ["", "../x", "unit.service", true, "20261005T130000Z-ABC", `${FIRST}\n`]) {
      assert.throws(() => validateRequest({ operation, run_id }, policy0()), /run_id is missing or malformed/, `${operation} ${String(run_id)}`);
    }
  }
});

test("request: logs has a strict bounded tail", () => {
  assert.equal(validateRequest({ operation: "logs", run_id: FIRST }, policy0()).tail_lines, 200);
  assert.equal(validateRequest({ operation: "logs", run_id: FIRST, tail_lines: 17 }, policy0()).tail_lines, 17);
  assert.equal(validateRequest({ operation: "logs", run_id: FIRST }, load({ ...validPolicy(), maxLogLines: 50 })).tail_lines, 50);
  for (const value of [true, "17", 0, 1001, 1.5]) {
    assert.throws(() => validateRequest({ operation: "logs", run_id: FIRST, tail_lines: value }, policy0()), /tail_lines must be an integer from 1 to 1000/);
  }
});

test("request: status wait_s is bounded", () => {
  assert.equal(validateRequest({ operation: "status", run_id: FIRST }, policy0()).wait_s, 0);
  for (const bad of [-1, 601, true, "5", 1.5]) {
    assert.throws(() => validateRequest({ operation: "status", run_id: FIRST, wait_s: bad }, policy0()), /wait_s must be an integer from 0 to 600/);
  }
});

test("request: unknown operations and escape fields reject", () => {
  for (const request of [
    {}, { operation: "exec", command: "id" },
    { operation: "status", run_id: FIRST, env: { A: "B" } },
    { operation: "start", mode: "app", worktree_path: "/home/jonathan/worktrees/klaffat-topic", port: 9999 },
    { operation: "stop", run_id: FIRST, mode: "app" },
  ]) assert.throws(() => validateRequest(request, policy0()), Error, JSON.stringify(request));
  assert.throws(() => validateRequest({ operation: "exec" }, policy0()), /operation must be start, status, logs, http_get, stop, or current/);
  assert.throws(() => validateRequest({ operation: "stop", run_id: FIRST, mode: "app", env: 1 }, policy0()), /unexpected fields for stop: env, mode/);
  assert.throws(() => validateRequest(null, policy0()), /request arguments must be an object/);
});

test("request: current accepts no caller-selected handle", () => {
  assert.deepEqual(validateRequest({ operation: "current" }, policy0()), { operation: "current" });
  for (const request of [{ operation: "current", run_id: FIRST }, { operation: "current", mode: "real_calendar" }]) {
    assert.throws(() => validateRequest(request, policy0()), /unexpected fields/);
  }
});

// ---------------------------------------------------------------- worktree validation

function worktreeFixture(): ReturnType<typeof linkedWorktree> & { base: string; policy: Policy; specRoot: string } {
  const base = temp();
  const fx = linkedWorktree(base);
  const specRoot = join(fx.worktree, "tests", "e2e", "tests");
  mkdirSync(specRoot, { recursive: true });
  writeFileSync(join(specRoot, "calendar.spec.ts"), "// fixture\n");
  return { ...fx, base, specRoot, policy: basePolicy(base) };
}

test("worktree: accepts the expected linked Klaffat worktree", () => {
  const fx = worktreeFixture();
  assert.equal(validateWorktree(fx.worktree, fx.policy), fx.worktree);
});

test("worktree: rejects the primary, nested, lookalike and symlinked paths", () => {
  const fx = worktreeFixture();
  mkdirSync(join(fx.worktree, "nested"));
  mkdirSync(join(fx.root, "other-topic"));
  symlinkSync(fx.worktree, join(fx.root, "klaffat-alias"));
  mkdirSync(join(fx.root, "klaffat-"));
  for (const path of [fx.primary, join(fx.worktree, "nested"), join(fx.root, "other-topic"), join(fx.root, "klaffat-alias"), join(fx.root, "klaffat-"), "relative"]) {
    assert.throws(() => validateWorktree(path, fx.policy), Error, path);
  }
});

test("worktree: rejects a normal clone and another common directory", () => {
  const fx = worktreeFixture();
  mkdirSync(join(fx.root, "klaffat-normal", ".git"), { recursive: true });
  const otherGitdir = join(fx.base, "other.git", "worktrees", "other");
  mkdirSync(otherGitdir, { recursive: true });
  mkdirSync(join(fx.root, "klaffat-other"));
  writeFileSync(join(fx.root, "klaffat-other", ".git"), `gitdir: ${otherGitdir}\n`);
  writeFileSync(join(otherGitdir, "commondir"), "../..\n");
  for (const path of [join(fx.root, "klaffat-normal"), join(fx.root, "klaffat-other")]) assert.throws(() => validateWorktree(path, fx.policy), Error, path);
});

test("worktree: rejects a directory forged from another worktree's admin dir", () => {
  const fx = worktreeFixture();
  const forged = join(fx.root, "klaffat-forged");
  mkdirSync(forged);
  writeFileSync(join(forged, ".git"), `gitdir: ${fx.gitdir}\n`);
  assert.throws(() => validateWorktree(forged, fx.policy), /back-pointer/);
});

test("worktree: rejects an unexpected or ambiguous origin", () => {
  const fx = worktreeFixture();
  for (const text of [
    '[remote "origin"]\n\turl = https://github.com/attacker/klaffat.git\n',
    '[remote "upstream"]\n\turl = https://github.com/example/klaffat.git\n',
    '[remote "origin"]\n\turl = https://github.com/example/klaffat.git\n\turl = https://github.com/attacker/klaffat.git\n',
  ]) {
    writeFileSync(join(fx.common, "config"), text);
    assert.throws(() => validateWorktree(fx.worktree, fx.policy), Error, text);
  }
});

test("worktree: origin parsing follows git config syntax as before", () => {
  const fx = worktreeFixture();
  const accepted = [
    `# comment\n[core]\n\turl = https://github.com/attacker/x.git\n[ REMOTE  "origin" ]\r\n  URL=  ${ORIGIN}  \r\n; url = ignored\n`,
    `[remote "origin"]\n\tfetch = +refs/heads/*\n\turl = ${ORIGIN}\n[remote "fork"]\n\turl = https://github.com/attacker/x.git\n`,
  ];
  for (const text of accepted) {
    writeFileSync(join(fx.common, "config"), text);
    assert.equal(validateWorktree(fx.worktree, fx.policy), fx.worktree, JSON.stringify(text));
  }
  writeFileSync(join(fx.common, "config"), `[remote "origin"]\n\turl = ${ORIGIN}\n\tURL = ${ORIGIN}\n`);
  assert.throws(() => validateWorktree(fx.worktree, fx.policy), /exactly one URL/);
});

test("worktree: rejects symlinked git metadata", () => {
  const fx = worktreeFixture();
  unlinkSync(join(fx.worktree, ".git"));
  writeFileSync(join(fx.base, "git-pointer"), `gitdir: ${fx.gitdir}\n`);
  symlinkSync(join(fx.base, "git-pointer"), join(fx.worktree, ".git"));
  assert.throws(() => validateWorktree(fx.worktree, fx.policy), /regular non-symlink/);
});

test("spec: accepts one existing top-level e2e spec", () => {
  const fx = worktreeFixture();
  assert.equal(validateSpec(fx.worktree, "tests/e2e/tests/calendar.spec.ts"), "tests/calendar.spec.ts");
  assert.equal(validateSpec(fx.worktree, "tests/./e2e//tests/calendar.spec.ts"), "tests/calendar.spec.ts");
});

test("spec: rejects escapes, missing, nested and non-spec paths", () => {
  const fx = worktreeFixture();
  mkdirSync(join(fx.specRoot, "nested"));
  writeFileSync(join(fx.specRoot, "nested", "nested.spec.ts"), "// nested\n");
  for (const spec of [
    "/etc/passwd", "../calendar.spec.ts", "tests/e2e/tests/../calendar.spec.ts", "tests/e2e/tests/nested/nested.spec.ts",
    "tests/e2e/tests/missing.spec.ts", "tests/e2e/tests/calendar.ts", "--grep=calendar", "tests/e2e/tests/-x.spec.ts",
  ]) assert.throws(() => validateSpec(fx.worktree, spec), Error, spec);
});

test("spec: rejects a symlinked spec", () => {
  const fx = worktreeFixture();
  writeFileSync(join(fx.base, "outside.spec.ts"), "// outside\n");
  symlinkSync(join(fx.base, "outside.spec.ts"), join(fx.specRoot, "linked.spec.ts"));
  assert.throws(() => validateSpec(fx.worktree, "tests/e2e/tests/linked.spec.ts"), /owned regular file/);
});

// ---------------------------------------------------------------- run state

function stateFixture(): { base: string; policy: Policy; state: RunState } {
  const base = temp();
  const policy = basePolicy(base);
  return { base, policy, state: runState(policy, join(base, "worktrees", "klaffat-topic")) };
}

test("state: generated run ids are canonical and unique", () => {
  const first = newRunId();
  assert.match(first, /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{16}$/);
  assert.notEqual(first, newRunId());
});

test("state: the state root is created private and a run round-trips", () => {
  const { policy, state } = stateFixture();
  writeState(state, policy, { create: true });
  assert.equal(mode(policy.stateRoot), 0o700);
  const path = join(policy.stateRoot, `${FIRST}.json`);
  assert.equal(mode(path), 0o600);
  const sorted = Object.fromEntries(Object.entries(state).sort(([a], [b]) => (a < b ? -1 : 1)));
  assert.equal(readFileSync(path, "utf8"), `${JSON.stringify(sorted)}\n`);
  assert.deepEqual(readState(FIRST, policy), state);
  assert.throws(() => writeState(state, policy, { create: true }), /already exists/);
  assert.deepEqual(readdirSync(policy.stateRoot), [`${FIRST}.json`]);
});

test("state: an unknown run_id is not guessed", () => {
  const { policy } = stateFixture();
  assert.throws(() => readState(FIRST, policy), /unknown run_id/);
});

test("state: root and file permissions fail closed", () => {
  const { policy, state } = stateFixture();
  mkdirSync(policy.stateRoot);
  chmodSync(policy.stateRoot, 0o755);
  assert.throws(() => writeState(state, policy, { create: true }), /private/);
  chmodSync(policy.stateRoot, 0o700);
  writeState(state, policy, { create: true });
  chmodSync(join(policy.stateRoot, `${FIRST}.json`), 0o644);
  assert.throws(() => readState(FIRST, policy), /private/);
});

test("state: symlinked or malformed state is rejected", () => {
  const { base, policy, state } = stateFixture();
  mkdirSync(policy.stateRoot);
  chmodSync(policy.stateRoot, 0o700);
  writeFileSync(join(base, "outside.json"), JSON.stringify(state));
  const path = join(policy.stateRoot, `${FIRST}.json`);
  symlinkSync(join(base, "outside.json"), path);
  assert.throws(() => readState(FIRST, policy), /private 0600 regular file/);
  unlinkSync(path);
  writeFileSync(path, JSON.stringify({ ...state, injected: "value" }), { mode: 0o600 });
  assert.throws(() => readState(FIRST, policy), /schema/);
  writeFileSync(path, JSON.stringify(state).replace('"version":1', '"version":1.0'));
  assert.throws(() => readState(FIRST, policy), /version/);
  writeFileSync(path, "{not json");
  assert.throws(() => readState(FIRST, policy), /malformed/);
  writeFileSync(path, JSON.stringify({ ...state, run_id: SECOND, unit_name: `klaffat-app-runner-${SECOND}` }));
  assert.throws(() => readState(FIRST, policy), /does not match/);
});

test("state: a real-calendar state cannot claim a unit", () => {
  const { policy, base } = stateFixture();
  const state = runState(policy, join(base, "worktrees", "klaffat-topic"), { mode: "real_calendar" });
  writeState(state, policy, { create: true });
  assert.equal(readState(FIRST, policy).mode, "real_calendar");
  assert.throws(() => writeState({ ...state, unit_name: `klaffat-app-runner-${FIRST}` }, policy, { create: false }), /unit_name/);
});

test("state: version is exactly the integer 1", () => {
  const { policy, state } = stateFixture();
  for (const version of [true, 0, 2, "1", 1.5]) {
    assert.throws(() => writeState({ ...state, version } as unknown as RunState, policy, { create: true }), /version/, String(version));
  }
});

test("state: fields outside policy are rejected", () => {
  const { policy, state, base } = stateFixture();
  for (const [key, value, why] of [
    ["worktree_path", "/elsewhere/klaffat-topic", /outside policy/],
    ["worktree_path", join(base, "worktrees", "other"), /outside policy/],
    ["created_at", "2026-10-05 13:00:00", /created_at/],
    ["phase", "exploded", /phase/],
    ["exit_code", true, /exit_code/],
    ["url", "", /url/],
    ["artifact_path", "a\0b", /artifact_path/],
  ] as const) {
    assert.throws(() => writeState({ ...state, [key]: value } as RunState, policy, { create: true }), why, `${key}=${String(value)}`);
  }
});

// ---------------------------------------------------------------- argv

function argvFixture(): { base: string; worktree: string; policy: Policy } {
  const base = temp();
  const worktree = join(base, "worktrees", "klaffat-topic");
  runnerScripts(worktree);
  return { base, worktree, policy: basePolicy(base) };
}
const payloadOf = (argv: string[]): string[] => argv.slice(argv.indexOf("--") + 1);

function devShellPrefix(worktree: string, policy: Policy): string[] {
  return [
    process.execPath, SANDBOX_EXEC, join(worktree, "target", "klaffat-app-runner", "home"), "--",
    policy.nixExecutable, "develop", worktree, "--command",
  ];
}

test("argv: real_calendar runs only the fixed launcher on the selected worktree", () => {
  const { worktree, policy } = argvFixture();
  assert.deepEqual(buildStartArgv(runState(policy, worktree, { mode: "real_calendar" }), policy), [policy.realCalendarExecutable, "start", worktree]);
  assert.throws(() => buildStartArgv(runState(policy, worktree, { mode: "real_calendar" }), policy, "tests/x.spec.ts"), /does not accept a spec/);
});

test("argv: the mock app runs the e2e harness with the fixed hold helper", () => {
  const { worktree, policy } = argvFixture();
  assert.deepEqual(payloadOf(buildStartArgv(runState(policy, worktree), policy)), [
    ...devShellPrefix(worktree, policy), policy.bashExecutable, join(worktree, "scripts", "e2e-run"), "--command", "--", process.execPath, HOLD,
  ]);
});

test("argv: e2e maps only the optional validated spec", () => {
  const { worktree, policy } = argvFixture();
  const state = runState(policy, worktree, { mode: "e2e" });
  const prefix = [...devShellPrefix(worktree, policy), process.execPath, E2E_DEPS, "--", policy.bashExecutable, join(worktree, "scripts", "e2e-run")];
  assert.deepEqual(payloadOf(buildStartArgv(state, policy)), prefix);
  assert.deepEqual(payloadOf(buildStartArgv(state, policy, "tests/calendar.spec.ts")), [...prefix, "--", "tests/calendar.spec.ts"]);
  assert.throws(() => buildStartArgv(state, policy, "--grep=x"), /internal E2E spec path is malformed/);
});

test("argv: the design export uses only the repository entry point", () => {
  const { worktree, policy } = argvFixture();
  assert.deepEqual(payloadOf(buildStartArgv(runState(policy, worktree, { mode: "claude_design_export" }), policy)), [
    ...devShellPrefix(worktree, policy), process.execPath, E2E_DEPS, "--", policy.bashExecutable, join(worktree, "scripts", "export-claude-design.sh"),
  ]);
});

test("shipped helpers: ours, or root-owned and unwritable in the Nix store; nothing else", () => {
  const me = 1003;
  assert.equal(shippedHelperOwnerOk("/home/x/runtime/mcps/klaffat-app-runner/hold.mts", me, 0o100644, me), true);
  assert.equal(shippedHelperOwnerOk("/nix/store/abc-klaffat-app-runner-mcp/share/klaffat-app-runner-mcp/hold.mts", 0, 0o100444, me), true);
  assert.equal(shippedHelperOwnerOk("/nix/store/abc/hold.mts", 0, 0o100664, me), false, "group-writable");
  assert.equal(shippedHelperOwnerOk("/nix/store/abc/hold.mts", 0, 0o100646, me), false, "world-writable");
  assert.equal(shippedHelperOwnerOk("/var/lib/claude-runtime/checkout/hold.mts", 0, 0o100444, me), false, "root outside the store");
  assert.equal(shippedHelperOwnerOk("/nix/store/abc/hold.mts", 1004, 0o100444, me), false, "another user in the store");
  assert.equal(shippedHelperOwnerOk("/nix/storefake/hold.mts", 0, 0o100444, me), false, "store prefix lookalike");
});

test("argv: missing or non-executable repository scripts are refused", () => {
  const { worktree, policy } = argvFixture();
  chmodSync(join(worktree, "scripts", "e2e-run"), 0o600);
  assert.throws(() => buildStartArgv(runState(policy, worktree), policy), /Klaffat E2E runner must be an owned canonical regular file/);
  unlinkSync(join(worktree, "scripts", "export-claude-design.sh"));
  assert.throws(() => buildStartArgv(runState(policy, worktree, { mode: "claude_design_export" }), policy), /Claude Design exporter is missing/);
});

test("argv: transient unit name, properties and environment are derived", () => {
  const { worktree, policy } = argvFixture();
  const argv = buildStartArgv(runState(policy, worktree), policy);
  const gid = process.getgid?.() ?? -1;
  const runtimeName = `k-${FIRST.slice(-10)}`;
  assert.equal(argv[0], policy.systemdRunExecutable);
  assert.ok(argv.includes("--user"));
  assert.ok(argv.includes(`--unit=klaffat-app-runner-${FIRST}`));
  assert.ok(argv.includes(`--working-directory=${worktree}`));
  for (const prop of [
    "Type=exec", "KillMode=control-group", "RemainAfterExit=yes", "UMask=0077", "TimeoutStopSec=30s", "NoNewPrivileges=yes",
    "PrivateDevices=yes", "PrivateTmp=yes", `TemporaryFileSystem=/run/user/${UID}:mode=0700,uid=${UID},gid=${gid}`,
    "ProtectClock=yes", "ProtectControlGroups=yes", "ProtectHome=tmpfs", "ProtectHostname=yes", "ProtectKernelLogs=yes",
    "ProtectKernelModules=yes", "ProtectKernelTunables=yes", "ProtectProc=invisible", "ProtectSystem=strict", "ProcSubset=pid",
    "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6", "RestrictRealtime=yes", "RestrictSUIDSGID=yes", "LockPersonality=yes",
    "CapabilityBoundingSet=", "AmbientCapabilities=", "SystemCallArchitectures=native",
    `InaccessiblePaths=-/run/user/${UID}/bus -/run/user/${UID}/systemd -/run/dbus/system_bus_socket -/run/systemd/private`,
    `BindPaths=${worktree}`, `BindReadOnlyPaths=${policy.klaffatPrimary}/.git`, `BindReadOnlyPaths=${RUNNER_DIR}`,
    `RuntimeDirectory=${runtimeName}`, "RuntimeDirectoryMode=0700", "RuntimeDirectoryPreserve=yes",
  ]) assert.ok(argv.includes(`--property=${prop}`), prop);
  assert.ok(argv.includes(`--setenv=HOME=${join(worktree, "target", "klaffat-app-runner", "home")}`));
  assert.ok(argv.includes(`--setenv=XDG_RUNTIME_DIR=/run/user/${UID}/${runtimeName}`));
  assert.ok(argv.includes("--setenv=LANG=C.UTF-8"));
  assert.ok(argv.includes("--quiet"));
  const joined = argv.join("\n");
  // A user manager cannot enforce eBPF IP filters; claiming one would lie.
  assert.ok(!joined.includes("IPAddress"));
  assert.ok(!joined.includes("sh -c"));
  assert.ok(!joined.includes("EnvironmentFile"));
  assert.equal(RUNNER_DIR, HERE);
});

// ---------------------------------------------------------------- helpers in the unit

test("hold helper waits for a signal and exits cleanly", async () => {
  const proc = spawn(process.execPath, [HOLD], { stdio: ["ignore", "pipe", "pipe"] });
  closers.push(() => { if (proc.exitCode === null) proc.kill("SIGKILL"); });
  let stdout = "";
  let stderr = "";
  proc.stderr.on("data", (c: Buffer) => { stderr += c.toString(); });
  await new Promise<void>((resolve) => proc.stdout.on("data", (c: Buffer) => { stdout += c.toString(); if (stdout.includes("\n")) resolve(); }));
  assert.equal(stdout, "klaffat-app-runner: holding app\n");
  proc.kill("SIGTERM");
  const code = await new Promise<number | null>((resolve) => proc.on("close", resolve));
  assert.equal(code, 0);
  assert.equal(stderr, "");
});

test("sandbox_exec tightens only an owned real directory", () => {
  const raw = temp();
  const runtime = join(raw, "runtime");
  mkdirSync(runtime);
  chmodSync(runtime, 0o755);
  prepareRuntimeParent(runtime, UID);
  assert.equal(mode(runtime), 0o700);
  symlinkSync(runtime, join(raw, "link"));
  assert.throws(() => prepareRuntimeParent(join(raw, "link"), UID), /real directory/);
  assert.throws(() => prepareRuntimeParent(join(raw, "missing"), UID), /runtime parent is unavailable/);
  assert.throws(() => prepareRuntimeParent(runtime, UID + 1), /owned real directory/);
});

test("sandbox_exec creates a private home and refuses links", () => {
  const raw = temp();
  const home = join(raw, "target", "klaffat-app-runner", "home");
  prepareHome(home, UID);
  assert.equal(mode(home), 0o700);
  prepareHome(home, UID);
  mkdirSync(join(raw, "elsewhere"));
  symlinkSync(join(raw, "elsewhere"), join(raw, "linked"));
  assert.throws(() => prepareHome(join(raw, "linked", "home"), UID), /canonical/);
  assert.throws(() => prepareHome("relative/home", UID), /home must be absolute/);
  writeFileSync(join(raw, "file"), "");
  assert.throws(() => prepareHome(join(raw, "file"), UID), /home could not be created/);
});

function runHelper(script: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: opts.cwd, env: opts.env ?? process.env, encoding: "utf8", timeout: 10_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test("sandbox_exec refuses a missing separator or a relative command with exit 126", () => {
  const home = join(temp(), "home");
  for (const [args, why] of [
    [[home, "/bin/sh"], /home and fixed command separator are required/],
    [[home, "x", "/bin/sh"], /home and fixed command separator are required/],
    [[home, "--", "sh", "-c", "true"], /fixed command must be absolute/],
  ] as const) {
    const r = runHelper(SANDBOX_EXEC, [...args]);
    assert.equal(r.status, 126, JSON.stringify(args));
    assert.match(r.stderr, /^klaffat-app-runner sandbox setup failed: /);
    assert.match(r.stderr, why);
  }
  assert.ok(!existsSync(home));
});

test("sandbox_exec prepares home, then execs the command with argv and environment intact", (t) => {
  const runtime = `/run/user/${UID}`;
  let info;
  try { info = lstatSync(runtime); } catch { /* absent */ }
  // The helper always tightens the real runtime parent; only run where that is a no-op.
  if (!info || !info.isDirectory() || info.uid !== UID || (info.mode & 0o7777) !== 0o700) {
    t.skip(`${runtime} is not an owned 0700 directory here`);
    return;
  }
  const home = join(temp(), "target", "klaffat-app-runner", "home");
  const r = runHelper(SANDBOX_EXEC, [home, "--", "/bin/sh", "-c", 'printf "%s|%s|%s" "$0" "$1" "$CANARY"', "arg0", "arg1"], { env: { ...process.env, CANARY: "inert-canary" } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "arg0|arg1|inert-canary");
  assert.equal(mode(home), 0o700);
});

test("e2e_deps installs the lockfile before running the command", () => {
  const sandbox = temp();
  mkdirSync(join(sandbox, "tests", "e2e"), { recursive: true });
  mkdirSync(join(sandbox, "bin"));
  writeFileSync(join(sandbox, "bin", "npm"), '#!/bin/sh\nprintf "%s|%s\\n" "$PWD" "$*" > "$NPM_LOG"\nexit "$NPM_EXIT"\n');
  chmodSync(join(sandbox, "bin", "npm"), 0o700);
  const env = { ...process.env, PATH: `${join(sandbox, "bin")}${delimiter}${process.env["PATH"] ?? ""}`, NPM_LOG: join(sandbox, "npm.log") };
  const args = ["--", "/bin/sh", "-c", "echo suite-ran"];
  const ok = runHelper(E2E_DEPS, args, { cwd: sandbox, env: { ...env, NPM_EXIT: "0" } });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, "klaffat-app-runner: installing tests/e2e packages (npm ci)\nsuite-ran\n");
  const [cwd, npmArgs] = readFileSync(join(sandbox, "npm.log"), "utf8").trim().split("|");
  assert.equal(cwd, join(sandbox, "tests", "e2e"));
  assert.equal(npmArgs, "ci --no-audit --no-fund --prefer-offline");
  const failed = runHelper(E2E_DEPS, args, { cwd: sandbox, env: { ...env, NPM_EXIT: "3" } });
  assert.equal(failed.status, 1);
  assert.doesNotMatch(failed.stdout, /suite-ran/);
  assert.match(failed.stderr, /klaffat-app-runner: npm ci failed with exit 3/);
  const bare = runHelper(E2E_DEPS, ["sh"], { cwd: sandbox, env });
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /klaffat-app-runner: fixed command separator is required/);
});

test("e2e_deps resolves a bare command on PATH, as execvp did", () => {
  const sandbox = temp();
  mkdirSync(join(sandbox, "tests", "e2e"), { recursive: true });
  mkdirSync(join(sandbox, "bin"));
  writeFileSync(join(sandbox, "bin", "npm"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(sandbox, "bin", "suite"), '#!/bin/sh\necho "suite $1"\n');
  chmodSync(join(sandbox, "bin", "npm"), 0o700);
  chmodSync(join(sandbox, "bin", "suite"), 0o700);
  const r = runHelper(E2E_DEPS, ["--", "suite", "one"], { cwd: sandbox, env: { ...process.env, PATH: join(sandbox, "bin") } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /suite one\n$/);
});

// ---------------------------------------------------------------- lifecycle

function lifecycleFixture(): { base: string; worktree: string; policy: Policy } {
  const base = temp();
  const { worktree } = linkedWorktree(base);
  runnerScripts(worktree);
  mkdirSync(join(base, "run"));
  const policy = basePolicy(base);
  policy.userBusSocket = join(base, "run", "bus");
  return { base, worktree, policy };
}

async function start(
  policy: Policy, worktree: string, mode: RunState["mode"], runner: Runner,
  opts: { runId?: string; spec?: string; rec?: ReturnType<typeof newInFlight> } = {},
): Promise<RunState> {
  const request = { operation: "start" as const, mode, worktree_path: worktree, ...(opts.spec === undefined ? {} : { spec: opts.spec }) };
  return startRun(request, policy, { runner, rec: opts.rec, newRunId: () => opts.runId ?? FIRST });
}

test("lifecycle: start accepts a transient app and records owned state", async () => {
  const { policy, worktree } = lifecycleFixture();
  const runner = new FakeRunner([0, "Running as unit", ""]);
  const state = await start(policy, worktree, "app", runner.run);
  assert.equal(state.phase, "accepted");
  assert.equal(state.run_id, FIRST);
  assert.deepEqual(readState(FIRST, policy), state);
  assert.equal(runner.calls[0]?.argv[0], policy.systemdRunExecutable);
  assert.equal(runner.calls[0]?.timeoutMs, policy.commandTimeoutMs);
  const env = runner.calls[0]!.env;
  assert.deepEqual(Object.keys(env).sort(), ["DBUS_SESSION_BUS_ADDRESS", "HOME", "LANG", "LOGNAME", "PATH", "USER", "XDG_RUNTIME_DIR"]);
  assert.equal(env["DBUS_SESSION_BUS_ADDRESS"], `unix:path=${policy.userBusSocket}`);
  assert.equal(env["XDG_RUNTIME_DIR"], dirname(policy.userBusSocket));
});

test("lifecycle: an unproven worktree or spec never reaches the runner", async () => {
  const { policy, worktree, base } = lifecycleFixture();
  const runner = new FakeRunner();
  mkdirSync(join(base, "worktrees", "klaffat-fake"));
  await assert.rejects(start(policy, join(base, "worktrees", "klaffat-fake"), "app", runner.run), /Git pointer/);
  await assert.rejects(start(policy, worktree, "e2e", runner.run, { spec: "tests/e2e/tests/missing.spec.ts" }), /does not exist/);
  assert.deepEqual(runner.calls, []);
  assert.ok(!existsSync(policy.stateRoot));
});

test("lifecycle: an e2e start passes the validated spec to the unit", async () => {
  const { policy, worktree } = lifecycleFixture();
  const runner = new FakeRunner([0, "", ""]);
  await start(policy, worktree, "e2e", runner.run, { spec: "tests/e2e/tests/calendar.spec.ts" });
  assert.deepEqual(runner.calls[0]!.argv.slice(-2), ["--", "tests/calendar.spec.ts"]);
});

test("lifecycle: a failed transient acceptance remains queryable", async () => {
  const { policy, worktree } = lifecycleFixture();
  const state = await start(policy, worktree, "e2e", new FakeRunner([5, "", "unit refused"]).run);
  assert.deepEqual([state.phase, state.exit_code], ["failed", 5]);
  assert.deepEqual(readState(FIRST, policy), state);
});

test("lifecycle: real_calendar success is active and supersedes a prior run", async () => {
  const { policy, worktree } = lifecycleFixture();
  const first = await start(policy, worktree, "real_calendar", new FakeRunner([0, "ready", ""]).run);
  assert.deepEqual([first.phase, first.url], ["active", "http://localhost:3740"]);
  const runner = new FakeRunner([0, "ready", ""]);
  const second = await start(policy, worktree, "real_calendar", runner.run, { runId: SECOND });
  assert.equal(second.phase, "active");
  assert.equal(runner.calls[0]?.timeoutMs, policy.realStartTimeoutMs);
  assert.equal(readState(FIRST, policy).phase, "stopped");
  assert.equal(readRealOwner(policy), SECOND);
});

test("lifecycle: real_calendar refuses a dangling owner before the host launch", async () => {
  const { policy, worktree } = lifecycleFixture();
  await start(policy, worktree, "real_calendar", new FakeRunner([0, "ready", ""]).run);
  unlinkSync(join(policy.stateRoot, `${FIRST}.json`));
  const runner = new FakeRunner([0, "must not run", ""]);
  await assert.rejects(start(policy, worktree, "real_calendar", runner.run, { runId: SECOND }), /unknown run_id/);
  assert.deepEqual(runner.calls, []);
});

test("lifecycle: real_calendar persists a recoverable owner before the host launch", async () => {
  const { policy, worktree } = lifecycleFixture();
  const owners: Array<string | null> = [];
  const runner: Runner = async () => { owners.push(readRealOwner(policy)); throw new Error("launcher vanished"); };
  await assert.rejects(start(policy, worktree, "real_calendar", runner), /launcher vanished/);
  assert.deepEqual(owners, [FIRST]);
  // The failed launch restored the prior (absent) owner and recorded the failure.
  assert.equal(readRealOwner(policy), null);
  assert.deepEqual([readState(FIRST, policy).phase, readState(FIRST, policy).exit_code], ["failed", null]);
});

test("lifecycle: real_calendar cancellation does not interrupt the activation", async () => {
  const { policy, worktree, base } = lifecycleFixture();
  const launcher = join(base, "real-calendar-launcher");
  writeFileSync(launcher, "#!/bin/sh\nsleep 0.2\nexit 0\n");
  chmodSync(launcher, 0o700);
  policy.realCalendarExecutable = launcher;
  const rec = newInFlight();
  const pending = start(policy, worktree, "real_calendar", runArgv, { rec });
  for (let i = 0; i < 500 && rec.proc === null; i++) await sleep(10);
  assert.ok(rec.proc, "real launcher never started");
  onCancelled(rec);
  const state = await pending;
  assert.equal(rec.cancelled, true);
  assert.equal(state.phase, "active");
  assert.equal(readRealOwner(policy), FIRST);
  assert.equal((await currentRealState(policy)).run_id, FIRST);
});

function slowLauncher(base: string, policy: Policy, exitCode: number): void {
  const launcher = join(base, "real-calendar-launcher");
  writeFileSync(launcher, `#!/bin/sh\nsleep 0.4\nexit ${exitCode}\n`);
  chmodSync(launcher, 0o700);
  policy.realCalendarExecutable = launcher;
  policy.realStartTimeoutMs = 50;
}

async function waitForPhase(policy: Policy, phase: RunState["phase"]): Promise<RunState> {
  for (let i = 0; i < 250; i++) {
    const state = readState(FIRST, policy);
    if (state.phase === phase) return state;
    await sleep(20);
  }
  throw new Error(`run never reached ${phase}`);
}

test("lifecycle: a real_calendar start past its deadline keeps ownership until settled", async () => {
  const { policy, worktree, base } = lifecycleFixture();
  slowLauncher(base, policy, 0);
  const state = await start(policy, worktree, "real_calendar", runArgv, { rec: newInFlight() });
  assert.deepEqual([state.phase, state.exit_code], ["accepted", null]);
  assert.equal(readRealOwner(policy), FIRST);
  // While the launcher still runs, status reports it unchanged without
  // querying the host, and stop refuses to race the activation.
  assert.equal((await statusRun(FIRST, policy, { runner: new FakeRunner().run })).phase, "accepted");
  await assert.rejects(stopRun(FIRST, policy, { runner: new FakeRunner().run }), /still settling/);
  const settled = await waitForPhase(policy, "active");
  assert.equal(settled.url, "http://localhost:3740");
  assert.equal((await currentRealState(policy)).run_id, FIRST);
  assert.equal((await stopRun(FIRST, policy, { runner: new FakeRunner([0, "", ""]).run })).phase, "stopped");
  assert.equal(readRealOwner(policy), null);
  await assert.rejects(currentRealState(policy), /there is no current real-calendar run/);
});

test("lifecycle: a second real_calendar start is refused while one settles", async () => {
  const { policy, worktree, base } = lifecycleFixture();
  slowLauncher(base, policy, 0);
  await start(policy, worktree, "real_calendar", runArgv, { rec: newInFlight() });
  const runner = new FakeRunner();
  await assert.rejects(start(policy, worktree, "real_calendar", runner.run, { runId: SECOND }), /a real-calendar start is still settling; poll status/);
  assert.deepEqual(runner.calls, []);
  assert.equal(readState(SECOND, policy).phase, "failed");
  assert.equal(readRealOwner(policy), FIRST);
  await waitForPhase(policy, "active");
});

test("lifecycle: a real_calendar start failing after its deadline releases ownership", async () => {
  const { policy, worktree, base } = lifecycleFixture();
  slowLauncher(base, policy, 3);
  await start(policy, worktree, "real_calendar", runArgv, { rec: newInFlight() });
  const failed = await waitForPhase(policy, "failed");
  assert.equal(failed.exit_code, 3);
  assert.equal(readRealOwner(policy), null);
  const polled = await statusRun(FIRST, policy, { runner: new FakeRunner().run });
  assert.deepEqual([polled.phase, polled.exit_code], ["failed", 3]);
});

test("lifecycle: real_calendar status asks the fixed launcher", async () => {
  const { policy, worktree } = lifecycleFixture();
  await start(policy, worktree, "real_calendar", new FakeRunner([0, "ready", ""]).run);
  const down = new FakeRunner([4, "", "inactive"]);
  const state = await statusRun(FIRST, policy, { runner: down.run });
  assert.deepEqual(down.calls.map((c) => c.argv), [[policy.realCalendarExecutable, "status"]]);
  assert.deepEqual([state.phase, state.exit_code, state.url], ["failed", 4, "http://localhost:3740"]);
});

test("lifecycle: a status snapshot cannot overwrite a concurrent stop", async () => {
  const { policy, worktree } = lifecycleFixture();
  await start(policy, worktree, "app", new FakeRunner([0, "accepted", ""]).run);
  let stopper: Promise<RunState> | null = null;
  let stopDone = false;
  const status = new FakeRunner([0, SHOW_RUNNING, ""], [0, `${READY_MARKER}\n`, ""]);
  const racing: Runner = async (argv, env, timeoutMs) => {
    if (status.calls.length === 0) {
      stopper = stopRun(FIRST, policy, { runner: new FakeRunner([0, "", ""], [1, "", ""]).run }).finally(() => { stopDone = true; });
      await sleep(200);
      assert.equal(stopDone, false, "stop did not wait for status");
    }
    return status.run(argv, env, timeoutMs);
  };
  assert.equal((await statusRun(FIRST, policy, { runner: racing })).phase, "running");
  assert.ok(stopper);
  await stopper;
  assert.equal(readState(FIRST, policy).phase, "stopped");
});

test("lifecycle: status maps running, url, success and failure", async () => {
  const { policy, worktree } = lifecycleFixture();
  await start(policy, worktree, "app", new FakeRunner([0, "accepted", ""]).run);
  const running = new FakeRunner([0, SHOW_RUNNING, ""], [0, "application: http://127.0.0.1:41234\nklaffat-app-runner: holding app\n", ""]);
  let state = await statusRun(FIRST, policy, { runner: running.run });
  assert.deepEqual([state.phase, state.url], ["running", "http://127.0.0.1:41234"]);
  assert.deepEqual(running.calls[0]?.argv, [
    policy.systemctlExecutable, "--user", "show", `klaffat-app-runner-${FIRST}.service`,
    "--property=LoadState", "--property=ActiveState", "--property=SubState", "--property=Result", "--property=ExecMainStatus",
  ]);
  // Discovery reads the whole unit journal: a cold build prints thousands of
  // lines between the early URL line and readiness.
  assert.deepEqual(running.calls[1]?.argv, [
    policy.journalctlExecutable, "--user", `--unit=klaffat-app-runner-${FIRST}.service`, "--no-pager", "--output=cat",
    "--case-sensitive=yes", "--grep=^(application: |failure artifacts: |bundle: |klaffat\\-app\\-runner:\\ holding\\ app$)",
  ]);

  writeState({ ...state, phase: "accepted", exit_code: null }, policy, { create: false });
  state = await statusRun(FIRST, policy, { runner: new FakeRunner([0, SHOW_RUNNING, ""], [0, "application: http://127.0.0.1:41234\n", ""]).run });
  assert.deepEqual([state.phase, state.url], ["accepted", "http://127.0.0.1:41234"]);

  writeState({ ...state, mode: "e2e" }, policy, { create: false });
  state = await statusRun(FIRST, policy, { runner: new FakeRunner([0, SHOW_RUNNING.replace("SubState=running", "SubState=exited"), ""], [0, "e2e complete\n", ""]).run });
  assert.deepEqual([state.phase, state.exit_code], ["succeeded", 0]);

  state = await statusRun(FIRST, policy, {
    runner: new FakeRunner([0, "LoadState=loaded\nActiveState=failed\nSubState=failed\nResult=exit-code\nExecMainStatus=9\n", ""], [0, "failure artifacts: /tmp/e2e-artifacts/run\n", ""]).run,
  });
  assert.deepEqual([state.phase, state.exit_code, state.artifact_path], ["failed", 9, "/tmp/e2e-artifacts/run"]);

  state = await statusRun(FIRST, policy, { runner: new FakeRunner([0, SHOW_RUNNING, ""], [0, "failure artifacts: /a\nbundle: /b\nfailure artifacts: /c\n", ""]).run });
  assert.equal(state.artifact_path, "/b");

  state = await statusRun(FIRST, policy, { runner: new FakeRunner([0, "LoadState=loaded\nActiveState=activating\nSubState=start\n", ""], [1, "", ""]).run });
  assert.deepEqual([state.phase, state.exit_code], ["accepted", null]);

  state = await statusRun(FIRST, policy, { runner: new FakeRunner([0, "LoadState=loaded\nActiveState=inactive\nSubState=dead\nResult=success\nExecMainStatus=0\n", ""], [1, "", ""]).run });
  assert.deepEqual([state.phase, state.exit_code], ["stopped", 0]);
});

test("lifecycle: status of a vanished unit is failed", async () => {
  const { policy, worktree } = lifecycleFixture();
  await start(policy, worktree, "app", new FakeRunner([0, "accepted", ""]).run);
  const runner = new FakeRunner([0, "LoadState=not-found\nActiveState=inactive\n", ""]);
  const state = await statusRun(FIRST, policy, { runner: runner.run });
  assert.deepEqual([state.phase, state.exit_code], ["failed", null]);
  assert.equal(runner.calls.length, 1);
});

test("lifecycle: status wait blocks until the app is ready", async () => {
  const { policy, worktree } = lifecycleFixture();
  await start(policy, worktree, "app", new FakeRunner([0, "accepted", ""]).run);
  const show: RunResult = [0, SHOW_RUNNING, ""];
  const building: RunResult = [1, "application: http://127.0.0.1:41234\n", ""];
  const ready: RunResult = [0, `application: http://127.0.0.1:41234\n${READY_MARKER}\n`, ""];
  const sleeps: number[] = [];
  const record = async (s: number): Promise<void> => { sleeps.push(s); };
  const state = await awaitStatus(FIRST, policy, { waitS: 60, runner: new FakeRunner(show, building, show, building, show, ready).run, sleep: record });
  assert.deepEqual([state.phase, state.url], ["running", "http://127.0.0.1:41234"]);
  assert.deepEqual(sleeps, [2, 2]);
  // wait_s=0 is a single snapshot even while the build is still running.
  writeState({ ...state, phase: "accepted" }, policy, { create: false });
  const once = await awaitStatus(FIRST, policy, { waitS: 0, runner: new FakeRunner(show, building).run, sleep: record });
  assert.equal(once.phase, "accepted");
  assert.equal(sleeps.length, 2);
});

test("lifecycle: a cancelled status wait stops polling", async () => {
  const { policy, worktree } = lifecycleFixture();
  await start(policy, worktree, "app", new FakeRunner([0, "accepted", ""]).run);
  const rec = newInFlight();
  const sleeps: number[] = [];
  const runner = new FakeRunner([0, SHOW_RUNNING, ""], [1, "", ""]);
  const pending = awaitStatus(FIRST, policy, { waitS: 60, rec, runner: async (...a) => { const r = await runner.run(...a); onCancelled(rec); return r; }, sleep: async (s) => { sleeps.push(s); } });
  const state = await pending;
  assert.equal(state.phase, "accepted");
  assert.deepEqual(sleeps, []);
});

test("lifecycle: stop targets only the recorded unit and is idempotent", async () => {
  const { policy, worktree } = lifecycleFixture();
  await start(policy, worktree, "app", new FakeRunner([0, "accepted", ""]).run);
  const runtime = join(dirname(policy.userBusSocket), `k-${FIRST.slice(-10)}`);
  mkdirSync(runtime, { mode: 0o700 });
  writeFileSync(join(runtime, "artifact"), "temporary");
  // reset-failed exits 1 for a unit that is not failed; stop still succeeds.
  const runner = new FakeRunner([0, "", ""], [1, "", "not failed"]);
  const state = await stopRun(FIRST, policy, { runner: runner.run });
  assert.deepEqual([state.phase, state.exit_code], ["stopped", 0]);
  const unit = `klaffat-app-runner-${FIRST}.service`;
  assert.deepEqual(runner.calls.map((c) => c.argv), [
    [policy.systemctlExecutable, "--user", "stop", unit], [policy.systemctlExecutable, "--user", "reset-failed", unit],
  ]);
  assert.ok(!existsSync(runtime));
  assert.equal((await stopRun(FIRST, policy, { runner: new FakeRunner().run })).phase, "stopped");
});

test("lifecycle: a failed unit stop is reported and leaves the run", async () => {
  const { policy, worktree } = lifecycleFixture();
  await start(policy, worktree, "app", new FakeRunner([0, "accepted", ""]).run);
  await assert.rejects(stopRun(FIRST, policy, { runner: new FakeRunner([5, "", ""]).run }), /unit stop failed with exit 5/);
  assert.equal(readState(FIRST, policy).phase, "accepted");
});

test("lifecycle: stop refuses an unsafe runtime directory", async () => {
  const { policy, worktree, base } = lifecycleFixture();
  await start(policy, worktree, "app", new FakeRunner([0, "accepted", ""]).run);
  mkdirSync(join(base, "elsewhere"));
  writeFileSync(join(base, "elsewhere", "keep"), "inert-canary");
  symlinkSync(join(base, "elsewhere"), join(dirname(policy.userBusSocket), `k-${FIRST.slice(-10)}`));
  await assert.rejects(stopRun(FIRST, policy, { runner: new FakeRunner([0, "", ""], [0, "", ""]).run }), /refusing unsafe unit runtime cleanup/);
  assert.equal(readFileSync(join(base, "elsewhere", "keep"), "utf8"), "inert-canary");
});

test("lifecycle: stop keeps the exit code a finished run reported", async () => {
  const { policy, worktree } = lifecycleFixture();
  const state = await start(policy, worktree, "e2e", new FakeRunner([0, "accepted", ""]).run);
  writeState({ ...state, phase: "failed", exit_code: 1 }, policy, { create: false });
  const stopped = await stopRun(FIRST, policy, { runner: new FakeRunner([0, "", ""], [0, "", ""]).run });
  assert.deepEqual([stopped.phase, stopped.exit_code], ["stopped", 1]);
});

test("lifecycle: only the active real_calendar owner can stop the singleton", async () => {
  const { policy, worktree } = lifecycleFixture();
  await start(policy, worktree, "real_calendar", new FakeRunner([0, "ready", ""]).run);
  await start(policy, worktree, "real_calendar", new FakeRunner([0, "ready", ""]).run, { runId: SECOND });
  // Superseded ownership is already recorded as stopped. The old run's
  // idempotent stop must not invoke the singleton launcher or affect the owner.
  assert.equal((await stopRun(FIRST, policy, { runner: new FakeRunner().run })).phase, "stopped");
  const runner = new FakeRunner([0, "", ""]);
  assert.equal((await stopRun(SECOND, policy, { runner: runner.run })).phase, "stopped");
  assert.deepEqual(runner.calls[0]?.argv, [policy.realCalendarExecutable, "stop"]);
  // A non-owner that is not yet stopped is refused.
  writeState({ ...readState(FIRST, policy), phase: "active" }, policy, { create: false });
  await assert.rejects(stopRun(FIRST, policy, { runner: new FakeRunner().run }), /not the active real-calendar owner/);
});

// ---------------------------------------------------------------- redaction and logs

function logsFixture(): { policy: Policy; state: RunState } {
  const base = temp();
  const policy = basePolicy(base);
  const state = runState(policy, join(base, "worktrees", "klaffat-topic"), { phase: "running", url: "http://127.0.0.1:41234" });
  writeState(state, policy, { create: true });
  return { policy, state };
}

test("redaction: provider credentials, tokens, headers and capabilities", () => {
  const { policy } = logsFixture();
  const raw = [
    "KLAFFAT_GOOGLE_CLIENT_ID=google-client-canary",
    "KLAFFAT_GOOGLE_CLIENT_SECRET=google-secret-canary",
    '{"access_token":"access-canary","refresh_token":"refresh-canary","id_token":"id-canary"}',
    "Authorization: Bearer bearer-canary",
    "Cookie: session=cookie-canary",
    "redirect=https://example.test/cb?code=oauth-code-canary&state=state-canary",
    "url=http://localhost:3740/p/poll-capability-canary/results",
    "application: http://127.0.0.1:41234",
    "failure artifacts: /tmp/klaffat/e2e-artifacts/run",
    "exit_code=9",
  ].join("\n");
  const safe = safeOutput(raw, policy);
  for (const canary of ["google-client-canary", "google-secret-canary", "access-canary", "refresh-canary", "id-canary", "bearer-canary", "cookie-canary", "oauth-code-canary", "state-canary", "poll-capability-canary"]) {
    assert.ok(!safe.includes(canary), canary);
  }
  assert.match(safe, /\[REDACTED:/);
  for (const kept of ["application: http://127.0.0.1:41234", "failure artifacts: /tmp/klaffat/e2e-artifacts/run", "exit_code=9"]) assert.ok(safe.includes(kept), kept);
});

test("redaction: exact replacements, as the Python patterns produced them", () => {
  const cases: Array<[string, string]> = [
    ["  authorization :  Bearer x\nnext", `  authorization :  ${red("HEADER")}\nnext`],
    ["Set-Cookie: a=b\r\nkeep", `Set-Cookie: ${red("HEADER")}\nkeep`],
    ["access_token = abc def", `access_token = ${red("ASSIGNMENT")} def`],
    ["xACCESS_TOKEN=abc", "xACCESS_TOKEN=abc"],
    ["éACCESS_TOKEN=abc", "éACCESS_TOKEN=abc"],
    ['{"Password" : "p\\"w"}', `{"Password" : "${red("JSON")}"w"}`],
    ["/cb?STATE=abc&x=1#f", `/cb?STATE=${red("QUERY")}&x=1#f`],
    ["/Admin/secret?x", `/Admin/${red("CAPABILITY")}?x`],
    ["/edit/", "/edit/"],
  ];
  for (const [raw, want] of cases) assert.equal(redactOutput(raw), want, JSON.stringify(raw));
});

test("redaction: Unicode whitespace and case folding match Python's re", () => {
  // Python's \s covers \x1c-\x1f and \x85, and IGNORECASE folds the Kelvin
  // sign, long s and dotless i; a JS default regex would miss these lines.
  const cases: Array<[string, string]> = [
    ["\x1cAuthorization: Bearer x", `\x1cAuthorization: ${red("HEADER")}`],
    ["Cookie:\x85x", `Cookie:\x85${red("HEADER")}`],
    ["COOKIE: x", `COOKIE: ${red("HEADER")}`],
    ["authorızation: x", `authorızation: ${red("HEADER")}`],
    ["Authorization: a b", `Authorization: ${red("HEADER")}`],
    ["ACCESS_TOKEN=abc\x1fdef", `ACCESS_TOKEN=${red("ASSIGNMENT")}\x1fdef`],
    ["?code=abc\x85def", `?code=${red("QUERY")}\x85def`],
    ["/p/abc\x1cdef", `/p/${red("CAPABILITY")}\x1cdef`],
    ["ſet-cookie: x", `ſet-cookie: ${red("HEADER")}`],
  ];
  for (const [raw, want] of cases) assert.equal(redactOutput(raw), want, JSON.stringify(raw));
});

test("output: hard-bounded after redaction", () => {
  const { policy } = logsFixture();
  const safe = safeOutput("x".repeat(1000), { ...policy, maxOutputChars: 120 });
  assert.ok(safe.length <= 120);
  assert.ok(safe.endsWith("[output truncated]"));
  for (const limit of [1, 8, "\n[output truncated]".length]) assert.ok(safeOutput("x".repeat(1000), { ...policy, maxOutputChars: limit }).length <= limit);
  assert.equal(safeOutput("keep \t\n\x1c", policy), "keep");
  // The bound counts characters, as Python's len() did.
  assert.equal(safeOutput("\u{1F600}".repeat(5), { ...policy, maxOutputChars: 3 }), "\u{1F600}".repeat(3));
});

test("logs: exact owned unit and the requested tail", async () => {
  const { policy } = logsFixture();
  const runner = new FakeRunner([0, "Authorization: Bearer secret-value\nordinary line\n", ""]);
  const output = await logsRun(FIRST, policy, { tailLines: 17, runner: runner.run });
  assert.ok(!output.includes("secret-value"));
  assert.ok(output.includes("ordinary line"));
  assert.deepEqual(runner.calls[0]?.argv, [policy.journalctlExecutable, "--user", `--unit=klaffat-app-runner-${FIRST}.service`, "--no-pager", "--output=cat", "--lines=17"]);
  await assert.rejects(logsRun(FIRST, policy, { tailLines: 0, runner: runner.run }), /tail_lines is outside policy/);
});

test("logs: stderr and the exit code only on failure, then the tail", async () => {
  const { policy } = logsFixture();
  assert.equal(await logsRun(FIRST, policy, { tailLines: 5, runner: new FakeRunner([0, "a\nb\n", "housekeeping\n"]).run }), "a\nb");
  assert.equal(await logsRun(FIRST, policy, { tailLines: 3, runner: new FakeRunner([1, "a\nb\n", "no journal\n"]).run }), "b\nno journal\nexit=1");
});

test("logs: real_calendar delegates only to the fixed status", async () => {
  const { policy, state } = logsFixture();
  writeState({ ...state, mode: "real_calendar", unit_name: null, phase: "active", url: "http://localhost:3740" }, policy, { create: false });
  const runner = new FakeRunner([0, "service active\n", ""]);
  assert.equal(await logsRun(FIRST, policy, { tailLines: 5, runner: runner.run }), "service active");
  assert.deepEqual(runner.calls[0]?.argv, [policy.realCalendarExecutable, "status"]);
});

// ---------------------------------------------------------------- http_get

async function localApp(): Promise<string> {
  const server: HttpServer = createHttpServer((req, res) => {
    if (req.url === "/moved") { res.writeHead(302, { Location: "http://198.51.100.7/elsewhere" }).end(); return; }
    if (req.url === "/callback") { res.writeHead(302, { Location: "http://127.0.0.1/done?code=LOCATIONSECRET" }).end(); return; }
    if (req.url === "/hangup") { req.socket.destroy(); return; }
    let body: Buffer;
    let type: string;
    if (req.url === "/logo.png") { body = Buffer.from("\x89PNG\r\n", "latin1"); type = "image/png"; }
    else if (req.url === "/token") { body = Buffer.from('{"access_token": "BODYSECRET", "note": "ok"}\nAuthorization: Bearer HEADERSECRET\n'); type = "application/json"; }
    else if (req.url === "/quotes") { body = Buffer.from('"'.repeat(50_000)); type = "text/plain"; }
    else if (req.url === "/emoji") { body = Buffer.concat([Buffer.from("\u{1F600}é"), Buffer.from([0xff])]); type = "text/plain"; }
    else { body = Buffer.from(`<h1>klaffat home</h1> path=${req.url ?? ""} accept-encoding=${req.headers["accept-encoding"] ?? ""}`); type = "text/html; charset=utf-8"; }
    res.writeHead(req.url === "/missing" ? 404 : 200, { "Content-Type": type, "Content-Length": body.length }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function httpFixture(): Promise<{ policy: Policy; state: RunState; get: (path: string, p?: Policy) => Promise<HttpResult> }> {
  const base = temp();
  const policy = basePolicy(base);
  const state = runState(policy, join(base, "worktrees", "klaffat-topic"), { phase: "running", url: await localApp() });
  writeState(state, policy, { create: true });
  const get = async (path: string, p: Policy = policy): Promise<HttpResult> => {
    const request = validateRequest({ operation: "http_get", run_id: FIRST, path }, p);
    return httpGet(request.run_id!, request.path!, p);
  };
  return { policy, state, get };
}

async function toolOutput(policy: Policy, result: HttpResult): Promise<Record<string, unknown>> {
  const text = httpOutput(result, policy);
  assert.ok(text.length <= policy.maxOutputChars);
  return JSON.parse(text) as Record<string, unknown>;
}

test("http_get: fetches text from the run's own origin", async () => {
  const { get } = await httpFixture();
  const result = await get("/p?x=1");
  assert.equal(result.status, 200);
  assert.match(result.body, /klaffat home/);
  assert.match(result.body, /path=\/p\?x=1/);
  assert.match(result.body, /accept-encoding=identity/);
  assert.equal(result.truncated, false);
  assert.equal(result.content_type, "text/html; charset=utf-8");
  assert.equal(result.location, null);
  assert.equal((await get("/missing")).status, 404);
  assert.equal(validateRequest({ operation: "http_get", run_id: FIRST }, policy0()).path, "/");
});

test("http_get: redirects are reported, not followed", async () => {
  const { get } = await httpFixture();
  const result = await get("/moved");
  assert.equal(result.status, 302);
  assert.equal(result.location, "http://198.51.100.7/elsewhere");
  assert.doesNotMatch(result.body, /klaffat home/);
});

test("http_get: the tool output is Python's sorted json.dumps", async () => {
  const { policy, get } = await httpFixture();
  assert.equal(
    httpOutput(await get("/emoji"), policy),
    '{"body": "\\ud83d\\ude00\\u00e9\\ufffd", "content_type": "text/plain", "location": null, "status": 200, "truncated": false}',
  );
});

test("http_get: body secrets are redacted before serialization", async () => {
  const { policy, get } = await httpFixture();
  const result = await toolOutput(policy, await get("/token"));
  assert.doesNotMatch(String(result["body"]), /BODYSECRET|HEADERSECRET/);
  assert.match(String(result["body"]), /"note": "ok"/);
  assert.match(String(result["body"]), /Authorization: /);
});

test("http_get: a redacted location keeps the output valid JSON", async () => {
  const { policy, get } = await httpFixture();
  const result = await toolOutput(policy, await get("/callback"));
  assert.equal(result["status"], 302);
  assert.ok(String(result["location"]).startsWith("http://127.0.0.1/done?code="));
  assert.doesNotMatch(String(result["location"]), /LOCATIONSECRET/);
});

test("http_get: an escape-heavy body is shortened, not cut", async () => {
  const { policy, get } = await httpFixture();
  const result = await toolOutput(policy, await get("/quotes"));
  assert.equal(result["truncated"], true);
  assert.match(String(result["body"]), /^"+$/);
});

test("http_get: a body over the read limit is truncated", async () => {
  const { policy, get } = await httpFixture();
  const result = await get("/quotes", { ...policy, maxOutputChars: 300 });
  assert.equal(result.truncated, true);
  assert.equal(result.body.length, 300);
});

test("http_get: output too small for any result fails closed", async () => {
  const { policy, get } = await httpFixture();
  const tiny = { ...policy, maxOutputChars: 20 };
  const result = await get("/p", tiny);
  assert.throws(() => httpOutput(result, tiny), /too small/);
});

test("http_get: JSON authorization, cut secrets and quoted queries are redacted", () => {
  assert.doesNotMatch(redactOutput('{"authorization": "Bearer JSONAUTH"}'), /JSONAUTH/);
  const cut = redactOutput('{"access_token": "PARTIALSECR');
  assert.ok(cut.startsWith('{"access_token": "'));
  assert.doesNotMatch(cut, /PARTIALSECR/);
  const query = redactOutput('{"next": "/cb?code=QSECRET", "n": 1}');
  assert.doesNotMatch(query, /QSECRET/);
  assert.ok(query.endsWith('", "n": 1}'));
});

test("http_get: binary bodies are summarized", async () => {
  const { get } = await httpFixture();
  assert.equal((await get("/logo.png")).body, "[6 bytes of image/png content omitted]");
});

test("http_get: the caller cannot choose another origin", async () => {
  const { get } = await httpFixture();
  for (const path of ["//198.51.100.7/x", "http://198.51.100.7/", "/a#frag", "/ a", "x", "", `/${"a".repeat(2048)}`]) {
    await assert.rejects(get(path), /path must be an origin-relative URL path starting with a single \//, path.slice(0, 30));
  }
  assert.throws(() => validateRequest({ operation: "http_get", run_id: FIRST, url: "http://x/" }, policy0()), /unexpected fields/);
});

test("http_get: refuses runs without a ready loopback origin", async () => {
  const { policy, state, get } = await httpFixture();
  writeState({ ...state, phase: "accepted" }, policy, { create: false });
  await assert.rejects(get("/"), /no ready app/);
  writeState({ ...state, phase: "running", url: "http://198.51.100.7:80" }, policy, { create: false });
  await assert.rejects(get("/"), /not a loopback origin/);
  writeState({ ...state, phase: "running", url: "http://127.0.0.1:1/" }, policy, { create: false });
  await assert.rejects(get("/"), /not a loopback origin/);
});

test("http_get: an unreachable app is a request failure with a next step", async () => {
  const { policy, state, get } = await httpFixture();
  const closed = createNetServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>((resolve) => closed.close(() => resolve()));
  writeState({ ...state, url: `http://127.0.0.1:${port}` }, policy, { create: false });
  await assert.rejects(get("/"), /^Error: app request failed \(URLError\); check status and logs$/);
  writeState(state, policy, { create: false });
  await assert.rejects(get("/hangup"), /app request failed \(RemoteDisconnected\); check status and logs/);
});

// ---------------------------------------------------------------- processes

test("runner: cancellation terminates only the owned process group", async () => {
  const rec = newInFlight();
  const pending = runArgv([process.execPath, "-e", "setTimeout(() => {}, 60000)"], {}, 30000, rec);
  for (let i = 0; i < 500 && rec.proc === null; i++) await sleep(10);
  assert.ok(rec.proc, "child never started");
  const pid = rec.proc.pid!;
  onCancelled(rec);
  const [code] = await pending;
  assert.equal(rec.cancelled, true);
  assert.equal(code, -15);
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test("runner: a request cancelled before start never spawns", async () => {
  const rec = newInFlight();
  rec.cancelled = true;
  assert.deepEqual(await runArgv(["/nonexistent/never"], {}, 1000, rec), [130, "", "request cancelled before process start"]);
  assert.equal(rec.proc, null);
});

test("runner: output is decoded with universal newlines and the env is exactly the one given", async () => {
  const [code, stdout, stderr] = await runArgv(["/bin/sh", "-c", 'printf "a\\r\\nb\\rc|%s|%s" "$KEEP" "${HOME-unset}"; printf "e\\r\\n" >&2; exit 3'], { KEEP: "kept" }, 5000);
  assert.deepEqual([code, stdout, stderr], [3, "a\nb\nc|kept|unset", "e\n"]);
});

test("runner: a missing launcher is reported by its Python exception name", async () => {
  await assert.rejects(runArgv(["/nonexistent/launcher"], {}, 1000), /^Error: could not start fixed launcher: FileNotFoundError$/);
});

test("runner: a timeout kills the process group", async () => {
  const started = Date.now();
  const [code, , stderr] = await runArgv(["/bin/sh", "-c", "sleep 30 & sleep 30"], PATH_ONLY, 100);
  assert.equal(code, 124);
  assert.ok(stderr.endsWith("\nlauncher timed out"));
  assert.ok(Date.now() - started < 3000);
});

test("runner: a non-interruptible launcher timeout returns at the deadline", async () => {
  const rec = newInFlight();
  rec.interruptible = false;
  const settled: number[] = [];
  const settle = { deferred: false, callback: (rc: number): void => { settled.push(rc); } };
  const started = Date.now();
  const result = await runArgv(["/bin/sh", "-c", "sleep 0.5; exit 7"], PATH_ONLY, 10, rec, settle);
  assert.ok(Date.now() - started < 250);
  assert.deepEqual(result, [124, "", "trusted launcher exceeded its deadline and was allowed to settle"]);
  assert.equal(settle.deferred, true);
  for (let i = 0; i < 100 && settled.length === 0; i++) await sleep(20);
  assert.deepEqual(settled, [7]);
});

// ---------------------------------------------------------------- MCP end to end

function fakeHost(base: string): Record<string, string> {
  const bin = join(base, "bin");
  mkdirSync(bin);
  const write = (name: string, body: string): string => {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o700);
    return join(bin, name);
  };
  const generic = "#!/bin/sh\nexit 0\n";
  return {
    nixExecutable: write("nix", generic),
    bashExecutable: write("bash", generic),
    systemdRunExecutable: write("systemd-run", '#!/bin/sh\nprintf "%s\\n" "$@" > "$(dirname "$0")/systemd-run.argv"\n'),
    systemctlExecutable: write("systemctl", "#!/bin/sh\nif [ \"$2\" = show ]; then\n  printf '%s\\n' 'LoadState=loaded' 'ActiveState=active' 'SubState=running' 'Result=success' 'ExecMainStatus=0'\nfi\n"),
    journalctlExecutable: write("journalctl", "#!/bin/sh\nprintf '%s\\n' 'application: http://127.0.0.1:41234' 'klaffat-app-runner: holding app' 'Authorization: Bearer must-not-escape'\n"),
    realCalendarExecutable: write("calendar", generic),
  };
}

async function busSocket(path: string): Promise<void> {
  const server: NetServer = createNetServer();
  await new Promise<void>((resolve) => server.listen(path, resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
}

async function hostFixture(): Promise<{ base: string; worktree: string; policy: Record<string, unknown> }> {
  const base = temp();
  const { worktree } = linkedWorktree(base, "klaffat-protocol");
  runnerScripts(worktree);
  mkdirSync(join(base, "run"));
  await busSocket(join(base, "run", "bus"));
  const policy = {
    ...validPolicy(),
    worktreeRoot: join(base, "worktrees"),
    klaffatPrimary: join(base, "Repos", "klaffat"),
    allowedOrigins: [ORIGIN],
    stateRoot: join(base, "state"),
    flockExecutable: FLOCK,
    userBusSocket: join(base, "run", "bus"),
    ...fakeHost(base),
  };
  return { base, worktree, policy };
}

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;
const textOf = (res: ToolResult): string => (res.content as Array<{ text: string }>)[0]!.text;
const parseText = (res: ToolResult): Record<string, unknown> => JSON.parse(textOf(res)) as Record<string, unknown>;

test("mcp: a policy naming a missing executable or a non-socket bus is refused before any state", async () => {
  const { base, worktree, policy } = await hostFixture();
  writeFileSync(join(base, "config.json"), JSON.stringify({ appRunner: { ...policy, systemdRunExecutable: join(base, "bin", "absent") } }));
  const client = await connect(join(base, "config.json"));
  const res = await client.callTool({ name: "klaffat_app", arguments: { operation: "start", mode: "app", worktree_path: worktree } });
  assert.deepEqual(res.content, [{ type: "text", text: "ERROR: configured systemdRunExecutable is unavailable" }]);
  writeFileSync(join(base, "config.json"), JSON.stringify({ appRunner: { ...policy, userBusSocket: join(base, "config.json") } }));
  const bus = await client.callTool({ name: "klaffat_app", arguments: { operation: "current" } });
  assert.deepEqual(bus.content, [{ type: "text", text: "ERROR: configured user bus socket is not a socket" }]);
  assert.ok(!existsSync(join(base, "state")));
});

test("mcp: a symlinked config is refused", async () => {
  const { base, policy } = await hostFixture();
  writeFileSync(join(base, "real.json"), JSON.stringify({ appRunner: policy }));
  symlinkSync(join(base, "real.json"), join(base, "config.json"));
  const client = await connect(join(base, "config.json"));
  const res = await client.callTool({ name: "klaffat_app", arguments: { operation: "current" } });
  assert.deepEqual(res.content, [{ type: "text", text: "ERROR: app-runner config must be a bounded regular file" }]);
});

test("mcp: start, status, logs, refusals and stop through the in-memory client", async () => {
  const { base, worktree, policy } = await hostFixture();
  writeFileSync(join(base, "config.json"), JSON.stringify({ appRunner: policy }));
  const client = await connect(join(base, "config.json"));
  const call = (args: Record<string, unknown>): Promise<ToolResult> => client.callTool({ name: "klaffat_app", arguments: args });
  const started = await call({ operation: "start", mode: "app", worktree_path: worktree });
  assert.equal(started.isError, undefined, textOf(started));
  assert.match(textOf(started), /^\{"artifact_path": null, "created_at": "[0-9TZ:-]+", "exit_code": null, "mode": "app", "phase": "accepted", "run_id": "/);
  const runId = String(parseText(started)["run_id"]);
  const unitArgv = readFileSync(join(base, "bin", "systemd-run.argv"), "utf8").trim().split("\n");
  assert.ok(unitArgv.includes(`--unit=klaffat-app-runner-${runId}`));
  const status = parseText(await call({ operation: "status", run_id: runId, wait_s: 1 }));
  assert.deepEqual([status["phase"], status["url"]], ["running", "http://127.0.0.1:41234"]);
  const logs = textOf(await call({ operation: "logs", run_id: runId, tail_lines: 20 }));
  assert.ok(logs.includes(red("HEADER")));
  assert.doesNotMatch(logs, /must-not-escape/);
  assert.deepEqual((await call({ operation: "current" })).content, [{ type: "text", text: "ERROR: there is no current real-calendar run" }]);
  assert.deepEqual((await call({ operation: "stop", run_id: runId, path: "/" })).content, [{ type: "text", text: "ERROR: unexpected fields for stop: path" }]);
  assert.equal(parseText(await call({ operation: "stop", run_id: runId }))["phase"], "stopped");
});

test("mcp: a cancelled call terminates its process group", async () => {
  const { base, worktree, policy } = await hostFixture();
  const pidFile = join(base, "systemctl.pid");
  writeFileSync(policy["systemctlExecutable"] as string, `#!/bin/sh\necho $$ > ${pidFile}\nexec sleep 30\n`);
  writeFileSync(join(base, "config.json"), JSON.stringify({ appRunner: policy }));
  const client = await connect(join(base, "config.json"));
  const started = parseText(await client.callTool({ name: "klaffat_app", arguments: { operation: "start", mode: "app", worktree_path: worktree } }));
  const controller = new AbortController();
  const pending = client.callTool({ name: "klaffat_app", arguments: { operation: "status", run_id: started["run_id"] } }, { signal: controller.signal });
  for (let i = 0; i < 500 && !existsSync(pidFile); i++) await sleep(10);
  await sleep(50);
  const pid = Number(readFileSync(pidFile, "utf8"));
  controller.abort("test cancels");
  await assert.rejects(pending);
  for (let i = 0; i < 200; i++) {
    try { process.kill(pid, 0); } catch { break; }
    await sleep(10);
  }
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test("mcp: a client that disconnects does not kill an in-flight call", async () => {
  // Like the old runner draining its worker threads after stdin closed: a
  // half-run lifecycle step would strand a unit or its state.
  const { base, worktree, policy } = await hostFixture();
  const done = join(base, "systemctl.done");
  writeFileSync(policy["systemctlExecutable"] as string, `#!/bin/sh\nsleep 0.3\ntouch ${done}\n`);
  writeFileSync(join(base, "config.json"), JSON.stringify({ appRunner: policy }));
  const client = await connect(join(base, "config.json"));
  const started = parseText(await client.callTool({ name: "klaffat_app", arguments: { operation: "start", mode: "app", worktree_path: worktree } }));
  const pending = client.callTool({ name: "klaffat_app", arguments: { operation: "status", run_id: started["run_id"] } });
  pending.catch(() => { /* the closed client never gets this answer */ });
  await sleep(100);
  await client.close();
  for (let i = 0; i < 200 && !existsSync(done); i++) await sleep(10);
  assert.ok(existsSync(done), "the in-flight systemctl was killed on disconnect");
});

test("mcp: serves the tool over stdio from a copied server directory", async () => {
  const { base, worktree, policy } = await hostFixture();
  const serverDir = join(base, "server");
  mkdirSync(serverDir);
  for (const name of ["server.mts", "hold.mts", "sandbox_exec.mts", "e2e_deps.mts"]) copyFileSync(join(HERE, name), join(serverDir, name));
  symlinkSync(join(ROOT, "node_modules"), join(serverDir, "node_modules"));
  writeFileSync(join(serverDir, "config.json"), JSON.stringify({ appRunner: policy }));
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(serverDir, "server.mts")], stderr: "pipe" });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  try {
    assert.equal(client.getServerVersion()?.name, "klaffat-app-runner");
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["klaffat_app"]);
    const started = parseText(await client.callTool({ name: "klaffat_app", arguments: { operation: "start", mode: "app", worktree_path: worktree } }));
    assert.equal(started["phase"], "accepted");
    const unitArgv = readFileSync(join(base, "bin", "systemd-run.argv"), "utf8").trim().split("\n");
    assert.ok(unitArgv.includes(`--property=BindReadOnlyPaths=${serverDir}`));
    assert.ok(unitArgv.includes(join(serverDir, "hold.mts")));
    assert.equal(parseText(await client.callTool({ name: "klaffat_app", arguments: { operation: "status", run_id: started["run_id"] } }))["phase"], "running");
    assert.equal(parseText(await client.callTool({ name: "klaffat_app", arguments: { operation: "stop", run_id: started["run_id"] } }))["phase"], "stopped");
  } finally {
    await client.close();
  }
});
