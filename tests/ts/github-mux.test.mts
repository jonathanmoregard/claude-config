// node --test 'tests/ts/github-mux*.test.mts'
//
// runtime/mcps/github-mux/server.mts against fake children
// (github-mux-fixtures/fake-child.mts): which child answers a call, what is
// refused, and the argv and environment each child is started with.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, test, type TestContext } from "node:test";

import type { Client } from "@modelcontextprotocol/client";

import { childArgvs, MuxConfig } from "../../runtime/mcps/github-mux/server.mts";
import { connect, connectWith, textOf } from "./_lib/mcp.mts";

const SERVER = join(import.meta.dirname, "../../runtime/mcps/github-mux/server.mts");
const FAKE = join(import.meta.dirname, "github-mux-fixtures/fake-child.mts");
const TRACKED = join(import.meta.dirname, "../../runtime/mcps/github-mux/config.json");
const TOOLS = ["get_me", "list_pull_requests", "search_issues", "crash"];
// What the SDK's stdio client passes on by default; nothing else of the mux's
// environment may reach a child.
const SAFE_ENV = ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"];
// Write tools no agent may reach: dropping one from a child's --exclude-tools
// lets an agent merge, deploy or act as the account owner.
const FORBIDDEN_TOOLS = [
  "merge_pull_request", "pull_request_review_write", "delete_file", "create_repository", "fork_repository",
  "create_branch", "create_or_update_file", "push_files", "update_pull_request_branch", "actions_run_trigger",
];

interface RouteCase { name: string; tool?: string; arguments: Record<string, unknown>; expect: string }
interface ConfigCase { name: string; overrides?: object; drop?: string; raw?: unknown; argv?: Record<string, string[]>; refuse?: string }
const cases = JSON.parse(readFileSync(join(import.meta.dirname, "github-mux-fixtures/cases.json"), "utf8")) as {
  baseConfig: Record<string, unknown>;
  route: RouteCase[];
  config: ConfigCase[];
};

const dir = realpathSync(mkdtempSync(join(tmpdir(), "github-mux-test-")));
after(() => rmSync(dir, { recursive: true, force: true }));
// Not a shell script: a shell adds PWD and SHLVL to the environment under test.
const launcher = join(dir, "fake-child.mjs");
writeFileSync(launcher, `#!${process.execPath}\nawait import(${JSON.stringify(FAKE)});\n`, { mode: 0o755 });

let seq = 0;
function setup(ownerChildren: Record<string, string[]>, instructions = "fake guidance") {
  const record = join(dir, `record-${++seq}.jsonl`);
  const config = MuxConfig.parse({
    command: launcher,
    sharedArgs: ["--tools", TOOLS.join(","), "--instructions", instructions, "--record", record],
    defaultOwners: ["jonathanmoregard"],
    ownerChildren,
  });
  const file = join(dir, `config-${seq}.json`);
  writeFileSync(file, JSON.stringify(config));
  const spawned = (): Array<{ label: string; argv: string[]; env: string[] }> =>
    existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return { config, file, spawned };
}

async function open(t: TestContext, ownerChildren: Record<string, string[]>, deps: { startTimeoutMs?: number } = {}): Promise<Client> {
  const client = await connectWith(SERVER, { config: setup(ownerChildren).config, ...deps });
  t.after(() => client.close());
  return client;
}

/** Which child answered ("default", "acme", ...), or "refuse:<code>". */
async function outcome(client: Client, tool: string, args: Record<string, unknown>): Promise<{ by: string; echoed?: unknown; text: string }> {
  const result = await client.callTool({ name: tool, arguments: args });
  const text = textOf(result);
  if (result.isError) return { by: `refuse:${/^github-mux: ([a-z-]+):/.exec(text)?.[1] ?? "?"}`, text };
  const echo = JSON.parse(text) as { label: string; arguments: unknown };
  return { by: echo.label, echoed: echo.arguments, text };
}

const ROUTED = { acme: ["--label", "acme"], globex: ["--label", "globex"] };

test("cases.json route: each call reaches the child that owns its owner, unchanged, or is refused", async (t) => {
  const client = await open(t, ROUTED);
  for (const c of cases.route) {
    const got = await outcome(client, c.tool ?? "search_issues", c.arguments);
    assert.equal(got.by, c.expect, `${c.name}: ${got.text}`);
    if (!c.expect.startsWith("refuse:")) assert.deepEqual(got.echoed, c.arguments, c.name);
  }
});

test("cases.json config: accepted configs give each child its argv, others are refused at the issue path", () => {
  for (const c of cases.config) {
    const raw: Record<string, unknown> = { ...cases.baseConfig, ...c.overrides };
    if (c.drop) delete raw[c.drop];
    const parsed = MuxConfig.safeParse(c.raw ?? raw);
    if (c.refuse !== undefined) {
      assert.ok(!parsed.success, `${c.name}: accepted`);
      const paths = parsed.error.issues.map((i) => i.path.join("."));
      assert.ok(paths.includes(c.refuse), `${c.name}: issues at ${JSON.stringify(paths)}`);
      continue;
    }
    assert.ok(parsed.success, `${c.name}: ${parsed.error?.message}`);
    const argv = Object.fromEntries([...childArgvs(parsed.data)].map(([owner, a]) => [owner ?? "default", a]));
    const expected = Object.fromEntries(Object.entries(c.argv!).map(([owner, a]) => [owner, ["/bin/true", ...a]]));
    assert.deepEqual(argv, expected, c.name);
  }
});

test("the tracked config excludes every forbidden write tool in every child", () => {
  const config = MuxConfig.parse(JSON.parse(readFileSync(TRACKED, "utf8")));
  for (const [owner, argv] of childArgvs(config)) {
    assert.equal(argv.filter((a) => a === "--exclude-tools").length, 1, String(owner));
    const excluded = new Set(argv[argv.indexOf("--exclude-tools") + 1]!.split(","));
    for (const tool of FORBIDDEN_TOOLS) assert.ok(excluded.has(tool), `${owner ?? "default"} child does not exclude ${tool}`);
  }
});

test("real entry: lists the default child's tools once, routes a call, hands children their argv and no other environment", async (t) => {
  const { file, spawned } = setup(ROUTED);
  const client = await connect([SERVER, "--config", file], { GITHUB_PERSONAL_ACCESS_TOKEN: "canary", GH_TOKEN: "canary", MUX_SECRET: "canary" });
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [...TOOLS].sort());
  assert.equal(client.getServerVersion()?.name, "github");
  assert.equal((await outcome(client, "get_me", {})).by, "default");
  assert.equal((await outcome(client, "get_me", { owner: "acme" })).by, "acme");
  assert.equal((await outcome(client, "get_me", { owner: "globex" })).by, "globex");

  const byLabel = Object.fromEntries(spawned().map((s) => [s.label, s]));
  const shared = ["--tools", TOOLS.join(","), "--instructions", "fake guidance", "--record", join(dir, `record-${seq}.jsonl`)];
  assert.deepEqual(byLabel["default"]?.argv, shared);
  assert.deepEqual(byLabel["acme"]?.argv, ["--label", "acme", ...shared]);
  assert.deepEqual(byLabel["globex"]?.argv, ["--label", "globex", ...shared]);
  assert.equal(spawned().length, 3);
  for (const s of spawned()) {
    assert.deepEqual(s.env.filter((name) => !SAFE_ENV.includes(name)), [], `${s.label} child environment`);
  }
});

test("instructions: the default child's, then how searches reach each mapped owner", async (t) => {
  const client = await open(t, ROUTED);
  const instructions = client.getInstructions() ?? "";
  assert.ok(instructions.startsWith("fake guidance\n\n"), instructions);
  const added = instructions.slice("fake guidance".length);
  for (const word of ["acme", "globex", "org:", "repo:", "user:", "owner:"]) assert.ok(added.includes(word), word);
  assert.ok(!added.includes("jonathanmoregard"));
});

test("instructions: without mapped owners, exactly the default child's", async (t) => {
  const client = await open(t, {});
  assert.equal(client.getInstructions(), "fake guidance");
});

test("a child whose tool set differs from the default child's is fenced off", async (t) => {
  const client = await open(t, { acme: ["--label", "acme", "--extra-tools", "merge_pull_request"] });
  const { tools } = await client.listTools();
  assert.ok(!tools.some((tool) => tool.name === "merge_pull_request"));
  const fenced = await outcome(client, "list_pull_requests", { owner: "acme", repo: "app" });
  assert.equal(fenced.by, "refuse:unavailable");
  assert.match(fenced.text, /merge_pull_request/);
  assert.equal((await outcome(client, "merge_pull_request", { owner: "acme", repo: "app" })).by, "refuse:unknown-tool");
  assert.equal((await outcome(client, "get_me", {})).by, "default");
});

test("a child that fails to start yields errors for its owner, not a dead mux", async (t) => {
  const client = await open(t, { acme: ["--fail-start"] });
  const failed = await outcome(client, "list_pull_requests", { owner: "acme", repo: "app" });
  assert.equal(failed.by, "refuse:unavailable");
  assert.match(failed.text, /acme/);
  assert.equal((await outcome(client, "get_me", {})).by, "default");
});

test("a child that does not finish its handshake within the start timeout is unavailable", async (t) => {
  const client = await open(t, { acme: ["--label", "acme", "--start-delay", "3600"] }, { startTimeoutMs: 2000 });
  const asked = performance.now();
  assert.equal((await outcome(client, "get_me", { owner: "acme" })).by, "refuse:unavailable");
  // Well below the SDK's own 60s request timeout, which would also end the wait.
  assert.ok(performance.now() - asked < 10_000, "the start was not cut at the start timeout");
  assert.equal((await outcome(client, "get_me", {})).by, "default");
});

test("a child that crashes mid-call yields an error, and the mux keeps serving", async (t) => {
  const client = await open(t, ROUTED);
  assert.equal((await outcome(client, "crash", { owner: "acme" })).by, "refuse:call-failed");
  assert.equal((await outcome(client, "get_me", {})).by, "default");
  assert.ok((await client.callTool({ name: "get_me", arguments: { owner: "acme" } })).isError);
});

test("a slow child starts in the background and serves its first call", async (t) => {
  const started = performance.now();
  const client = await open(t, { acme: ["--label", "acme", "--start-delay", "4"] });
  assert.equal((await outcome(client, "get_me", {})).by, "default");
  assert.ok(performance.now() - started < 3500, "the default child waited for the slow one");
  assert.equal((await outcome(client, "list_pull_requests", { owner: "acme", repo: "app" })).by, "acme");
});

test("a hung child blocks neither initialize nor shutdown, and does not outlive the mux", async () => {
  const pidFile = join(dir, "hung.pid");
  const started = performance.now();
  const client = await connectWith(SERVER, { config: setup({ acme: ["--label", "acme", "--start-delay", "3600", "--pid-file", pidFile] }).config });
  assert.equal((await outcome(client, "get_me", {})).by, "default");
  assert.ok(performance.now() - started < 5000);
  while (!existsSync(pidFile)) await sleep(50);
  await client.close();
  const pid = Number(readFileSync(pidFile, "utf8"));
  for (let i = 0; i < 30 && isAlive(pid); i++) await sleep(100);
  if (isAlive(pid)) process.kill(pid, "SIGKILL");
  assert.ok(!isAlive(pid), `child ${pid} outlived the mux`);
});

test("a ready child gets a graceful stdio shutdown, not a kill", async () => {
  const exitFile = join(dir, "acme.exit");
  const client = await connectWith(SERVER, { config: setup({ acme: ["--label", "acme", "--exit-file", exitFile] }).config });
  assert.equal((await outcome(client, "get_me", { owner: "acme" })).by, "acme");
  await client.close();
  for (let i = 0; i < 30 && !existsSync(exitFile); i++) await sleep(100);
  assert.ok(existsSync(exitFile), "acme child was killed, not shut down");
});

test("the default child is required: the mux refuses to serve without it", async () => {
  const { file } = setup({});
  const bad = JSON.parse(readFileSync(file, "utf8"));
  bad.sharedArgs.push("--fail-start");
  writeFileSync(file, JSON.stringify(bad));
  const served = await connectWith(SERVER, { config: bad }).then(async (c) => (await c.close(), true), () => false);
  assert.ok(!served, "the mux served without its default child");
  const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
  const r = spawnSync(process.execPath, [SERVER, "--config", file], { input: `${JSON.stringify(initialize)}\n`, encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /default/);
});

test("real entry: a bad or missing config is refused with exit 2", () => {
  const file = join(dir, "bad-config.json");
  writeFileSync(file, JSON.stringify({ ...cases.baseConfig, extra: true }));
  for (const args of [["--config", file], ["--config", join(dir, "absent.json")], []]) {
    const r = spawnSync(process.execPath, [SERVER, ...args], { input: "", encoding: "utf8", timeout: 20000 });
    assert.equal(r.status, 2, `${JSON.stringify(args)}: ${r.stderr}`);
  }
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
