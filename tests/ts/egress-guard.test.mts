// node --test tests/ts/egress-guard.test.mts
//
// The egress-guard MCP server, ported from tests/test_egress_guard_mcp.py. No
// network: the server is pointed at a temp state dir and a temp policy file,
// and the tools only ever hand out permission; they never make a request.
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { EgressGuard } from "../../runtime/mcps/egress-guard/limiter.mts";
import { createServer } from "../../runtime/mcps/egress-guard/server.mts";

const RESOURCE = "forum.example.test";
const SERVER = new URL("../../runtime/mcps/egress-guard/server.mts", import.meta.url).pathname;
const SHIPPED_POLICY = new URL("../../runtime/mcps/egress-guard/egress-policy.json", import.meta.url);

const TEST_DEFAULTS = {
  min_interval_s: 0.1,
  window_s: 3600.0,
  max_requests: 100000,
  max_cost: 1e9,
  max_wait_s: 3600.0,
  block_cooldown_s: 86400.0,
};

class FakeClock {
  now = 1_000_000;
  time = (): number => this.now;
  sleep = async (s: number): Promise<void> => { if (s > 0) this.now += s; };
}

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function tmp(): { state: string; dir: string; policy: (defaults?: object, resources?: object) => string } {
  const dir = mkdtempSync(join(tmpdir(), "egress-guard-"));
  dirs.push(dir);
  const state = join(dir, "state");
  mkdirSync(state);
  return {
    state,
    dir,
    policy: (defaults = {}, resources = {}) => {
      const path = join(dir, "policy.json");
      writeFileSync(path, JSON.stringify({ defaults: { ...TEST_DEFAULTS, ...defaults }, resources }, null, 2));
      return path;
    },
  };
}

interface Result { isError?: boolean; content: { type: string; text: string }[] }

async function session(stateDir: string, policyPath: string, clock: FakeClock | null = new FakeClock()) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const guard = () => new EgressGuard(clock
    ? { stateDir, policyPath, timeFn: clock.time, sleepFn: clock.sleep }
    : { stateDir, policyPath });
  await createServer({ guard }).connect(serverSide);
  const client = new Client({ name: "egress-guard-test", version: "1.0" });
  await client.connect(clientSide);
  return {
    client,
    call: async (name: string, args: Record<string, unknown>): Promise<Result> =>
      (await client.callTool({ name, arguments: args })) as Result,
  };
}

const text = (r: Result): string => r.content.map((c) => c.text).join("");
const json = (r: Result): Record<string, unknown> => JSON.parse(text(r)) as Record<string, unknown>;
const isError = (r: Result): boolean => r.isError === true;
const num = (r: Result, key: string): number => json(r)[key] as number;

test("the server advertises the Python server's tools, descriptions and parameters", async () => {
  const e = tmp();
  const { client } = await session(e.state, e.policy());
  const { tools } = await client.listTools();
  type Prop = { type?: string; description?: string; items?: unknown };
  type Tool = { name: string; description: string; inputSchema: { properties: Record<string, Prop>; required?: string[] } };
  const python = JSON.parse(readFileSync(new URL("./fixtures/egress-guard-tools.json", import.meta.url), "utf8")) as Tool[];
  assert.deepEqual(tools.map((t) => t.name), python.map((t) => t.name));
  for (const want of python) {
    const got = tools.find((t) => t.name === want.name) as unknown as Tool;
    assert.equal(got.description, want.description, want.name);
    assert.deepEqual(Object.keys(got.inputSchema.properties), Object.keys(want.inputSchema.properties), want.name);
    assert.deepEqual([...(got.inputSchema.required ?? [])].sort(), [...(want.inputSchema.required ?? [])].sort(), want.name);
    for (const [key, prop] of Object.entries(want.inputSchema.properties)) {
      const have = got.inputSchema.properties[key] as Prop;
      assert.equal(have.type, prop.type, `${want.name}.${key}`);
      assert.equal(have.description, prop.description, `${want.name}.${key}`);
    }
  }
  const items = (tools.find((t) => t.name === "record_preflight")?.inputSchema.properties?.["checks"] as Prop).items as
    { properties: Record<string, Prop>; required: string[] };
  assert.deepEqual(Object.fromEntries(Object.entries(items.properties).map(([k, v]) => [k, v.type])), { name: "string", passed: "boolean" });
  assert.deepEqual([...items.required].sort(), ["name", "passed"]);
});

test("tool schemas expose no override knob", async () => {
  const banned = new Set(["force", "override", "bypass", "skip", "skip_floor", "ignore", "ignore_floor", "no_wait",
    "nowait", "allow", "unsafe", "emergency", "urgent", "priority"]);
  const e = tmp();
  const { client } = await session(e.state, e.policy());
  for (const tool of (await client.listTools()).tools) {
    const props = Object.keys(tool.inputSchema.properties ?? {});
    assert.deepEqual(props.filter((p) => banned.has(p)), [], tool.name);
  }
});

test("acquire grants and reports the floor", async () => {
  const e = tmp();
  const { call } = await session(e.state, e.policy({ min_interval_s: 0.05 }));
  const r = await call("acquire", { resource: RESOURCE, cost: 1 });
  assert.equal(isError(r), false);
  assert.deepEqual(Object.keys(json(r)), ["resource", "slot_at", "granted_at", "waited_s", "floor_s", "cost", "window_s",
    "requests_used", "max_requests", "cost_used", "max_cost", "granted"]);
  assert.equal(json(r)["granted"], true);
  assert.equal(num(r, "floor_s"), 0.05);
  assert.match(text(r), /^\{\n  "resource": "forum\.example\.test",\n/);
});

test("acquire enforces the floor across calls", async () => {
  const e = tmp();
  const { call } = await session(e.state, e.policy({ min_interval_s: 0.4, max_wait_s: 30.0 }));
  const first = await call("acquire", { resource: RESOURCE, min_interval_s: 5.0 });
  const second = await call("acquire", { resource: RESOURCE, min_interval_s: 0.0 });
  assert.equal(num(second, "floor_s"), 5.0);
  assert.ok(num(second, "slot_at") - num(first, "slot_at") >= 5.0 - 1e-9);
  assert.ok(num(first, "granted_at") >= num(first, "slot_at"));
  assert.ok(num(second, "granted_at") >= num(second, "slot_at"));
  assert.ok(num(second, "waited_s") > 0);
});

test("a cooldown makes acquire an error, not a grant", async () => {
  const e = tmp();
  const { call } = await session(e.state, e.policy({ min_interval_s: 0.0 }));
  const block = await call("record_block", { resource: RESOURCE, reason: "  bot challenge " });
  assert.deepEqual(Object.keys(json(block)), ["resource", "cooldown_until", "cooldown_remaining_s", "reason", "note"]);
  assert.equal(json(block)["reason"], "bot challenge");
  assert.equal(num(block, "cooldown_remaining_s"), 86400);
  const r = await call("acquire", { resource: RESOURCE });
  assert.equal(isError(r), true);
  assert.match(text(r), /^\[egress-guard\] REFUSED: forum\.example\.test: cooldown active, 86400s remaining/);
  assert.match(text(r), /bot challenge/);
});

test("budget exhaustion is an error, not a grant", async () => {
  const e = tmp();
  const { call } = await session(e.state, e.policy({ min_interval_s: 0.0, max_requests: 2 }));
  const rs = [];
  for (let i = 0; i < 3; i++) rs.push(await call("acquire", { resource: RESOURCE }));
  assert.deepEqual(rs.map(isError), [false, false, true]);
  assert.match(text(rs[2] as Result), /budget/i);
});

test("cost weighting is honoured over the wire", async () => {
  const e = tmp();
  const { call } = await session(e.state, e.policy({ min_interval_s: 0.0, max_requests: 1000, max_cost: 100.0 }));
  assert.equal(isError(await call("acquire", { resource: RESOURCE, cost: 100 })), false);
  const r = await call("acquire", { resource: RESOURCE, cost: 1 });
  assert.equal(isError(r), true);
  assert.match(text(r), /cost/i);
});

test("status reports budget consumption", async () => {
  const e = tmp();
  const { call } = await session(e.state, e.policy({ min_interval_s: 0.0, max_cost: 500.0 }));
  await call("acquire", { resource: RESOURCE, cost: 7 });
  const st = json(await call("status", { resource: RESOURCE }));
  assert.equal(st["requests_used"], 1);
  assert.equal(st["cost_used"], 7);
  assert.equal(st["max_cost"], 500);
  assert.equal(st["state_path"], new EgressGuard({ stateDir: e.state }).statePath(RESOURCE));
});

test("declare ratchets the floor up only", async () => {
  const e = tmp();
  const { call } = await session(e.state, e.policy({ min_interval_s: 0.0 }));
  const first = await call("declare", { resource: RESOURCE, min_interval_s: 9.0 });
  assert.deepEqual(json(first), {
    resource: RESOURCE,
    declared_s: 9,
    floor_s: 9,
    note: "floor is the strictest interval declared by any participant; it can be raised here but never lowered",
  });
  assert.equal(num(await call("declare", { resource: RESOURCE, min_interval_s: 0.1 }), "floor_s"), 9.0);
  assert.equal(num(await call("status", { resource: RESOURCE }), "floor_s"), 9.0);
});

test("a malformed policy refuses egress", async () => {
  const e = tmp();
  const bad = join(e.dir, "bad.json");
  writeFileSync(bad, "{oops");
  const r = await (await session(e.state, bad)).call("acquire", { resource: RESOURCE });
  assert.equal(isError(r), true);
  assert.match(text(r), /^\[egress-guard\] REFUSED: egress policy .* is unreadable/);
});

test("an unknown tool is rejected", async () => {
  const e = tmp();
  const { client } = await session(e.state, e.policy());
  await assert.rejects(client.callTool({ name: "definitely_not_a_tool", arguments: {} }), /not found/);
});

test("a missing or blank resource is an error that never reaches the guard", async () => {
  const e = tmp();
  const { call } = await session(e.state, e.policy());
  const missing = await call("acquire", {});
  assert.equal(isError(missing), true);
  assert.match(text(missing), /resource/i);
  for (const resource of ["", "  \x1c\x85"]) {
    const r = await call("acquire", { resource });
    assert.equal(text(r), "[egress-guard] bad request: argument `resource` is required and must be a non-empty string "
      + "(a host, API name or other blast-radius unit).");
  }
});

test("out-of-schema arguments are refused before the guard runs", async () => {
  const e = tmp();
  const { call } = await session(e.state, e.policy({ min_interval_s: 0.0 }));
  for (const [name, args] of [
    ["acquire", { resource: RESOURCE, force: true }],
    ["acquire", { resource: RESOURCE, cost: "1" }],
    ["acquire", { resource: RESOURCE, cost: true }],
    ["declare", { resource: RESOURCE }],
    ["declare", { resource: RESOURCE, min_interval_s: 1, expected_requests: 1.5 }],
    ["record_preflight", { resource: RESOURCE, checks: [{ name: "x", passed: "true" }] }],
    ["record_block", { resource: RESOURCE }],
  ] as const) {
    assert.equal(isError(await call(name, args)), true, `${name} ${JSON.stringify(args)}`);
  }
  assert.equal(num(await call("status", { resource: RESOURCE }), "requests_used"), 0);
  assert.equal(json(await call("status", { resource: RESOURCE }))["declaration"], null);
});

test("a blank reason or a negative cost is a bad request", async () => {
  const e = tmp();
  const { call } = await session(e.state, e.policy({ min_interval_s: 0.0 }));
  assert.equal(text(await call("record_block", { resource: RESOURCE, reason: " " })),
    "[egress-guard] bad request: argument `reason` is required for record_block.");
  assert.equal(text(await call("acquire", { resource: RESOURCE, cost: -1 })), "[egress-guard] bad request: cost must not be negative");
  assert.equal(text(await call("record_preflight", { resource: RESOURCE, checks: [] })),
    "[egress-guard] bad request: argument `checks` must be a non-empty list of {name, passed} objects — "
    + "name the invariants you actually proved on the bounded sample.");
});

test("an undeclared resource is refused over the wire", async () => {
  const e = tmp();
  const { call } = await session(e.state, e.policy({ min_interval_s: 0.0, require_declaration: true }));
  const refused = await call("acquire", { resource: RESOURCE });
  assert.equal(isError(refused), true);
  assert.match(text(refused), /blast-radius/);
  await call("declare", {
    resource: RESOURCE, min_interval_s: 0.0, expected_requests: 600, ceiling_requests: 900, pushback: "403 interstitial",
  });
  assert.equal(isError(await call("acquire", { resource: RESOURCE })), false);
  const declared = json(await call("status", { resource: RESOURCE }))["declaration"] as Record<string, unknown>;
  assert.equal(declared["expected_requests"], 600);
  assert.equal(declared["pushback"], "403 interstitial");
});

test("a preflight gates the wider run over the wire", async () => {
  const e = tmp();
  const { call } = await session(e.state, e.policy({ min_interval_s: 0.0, preflight_after_requests: 1 }));
  const a = await call("acquire", { resource: RESOURCE });
  const b = await call("acquire", { resource: RESOURCE });
  const p = await call("record_preflight", {
    resource: RESOURCE, checks: [{ name: "short page is not end-of-data", passed: true }], sample_requests: 8,
  });
  const c = await call("acquire", { resource: RESOURCE });
  assert.deepEqual([a, b, p, c].map(isError), [false, true, false, false]);
  assert.match(text(b), /preflight/i);
  assert.deepEqual((json(p)["preflight"] as Record<string, unknown>)["checks"], ["short page is not end-of-data"]);
  assert.equal((json(p)["preflight"] as Record<string, unknown>)["sample_requests"], 8);
});

test("a failing preflight is refused over the wire", async () => {
  const e = tmp();
  const { call } = await session(e.state, e.policy({ min_interval_s: 0.0 }));
  const r = await call("record_preflight", {
    resource: RESOURCE, checks: [{ name: "offset cap triggers a split", passed: false }], sample_requests: 4,
  });
  assert.equal(isError(r), true);
  assert.equal(text(r), "[egress-guard] bad request: preflight has failing checks and will not be recorded: offset cap triggers a split");
});

test("a gate that malfunctions refuses instead of granting", async () => {
  const e = tmp();
  const policy = e.policy({ min_interval_s: 0.0 });
  writeFileSync(join(e.dir, "not-a-dir"), "");
  const r = await (await session(join(e.dir, "not-a-dir", "state"), policy)).call("acquire", { resource: RESOURCE });
  assert.equal(isError(r), true);
  assert.match(text(r), /^\[egress-guard\] REFUSED: gate malfunctioned \(Error: ENOTDIR.*\)\. Treat this as a refusal; do not proceed with the request\.$/);
});

test("the shipped policy file is valid JSON and conservative", () => {
  const doc = JSON.parse(readFileSync(SHIPPED_POLICY, "utf8")) as { defaults: Record<string, number>; resources: Record<string, Record<string, number>> };
  assert.ok((doc.defaults["min_interval_s"] ?? 0) >= 2.0);
  assert.ok((doc.defaults["max_requests"] ?? Infinity) <= 1000);
  assert.ok((doc.defaults["max_cost"] ?? 0) > 0);
  for (const [name, o] of Object.entries(doc.resources)) assert.ok((o["min_interval_s"] ?? doc.defaults["min_interval_s"] ?? 0) > 0, name);
});

test("the shipped policy parses and validates for its own resources", () => {
  const g = new EgressGuard({ stateDir: tmp().state, policyPath: SHIPPED_POLICY.pathname });
  const doc = JSON.parse(readFileSync(SHIPPED_POLICY, "utf8")) as { resources: Record<string, unknown> };
  for (const name of [...Object.keys(doc.resources), "unlisted.example"]) assert.equal(g.resourcePolicy(name).require_declaration, true, name);
});

function stdioEnv(state: string, policy: string): Record<string, string> {
  return { ...process.env, EGRESS_GUARD_STATE: state, EGRESS_GUARD_POLICY: policy } as Record<string, string>;
}

test("serves the gate over stdio to an SDK client", async () => {
  const e = tmp();
  const transport = new StdioClientTransport({
    command: process.execPath, args: [SERVER], env: stdioEnv(e.state, e.policy({ min_interval_s: 0.0, max_requests: 1 })),
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ["acquire", "declare", "record_preflight", "status", "record_block"]);
    const ok = (await client.callTool({ name: "acquire", arguments: { resource: RESOURCE } })) as Result;
    assert.equal(ok.isError, undefined);
    const refused = (await client.callTool({ name: "acquire", arguments: { resource: RESOURCE } })) as Result;
    assert.equal(refused.isError, true);
    assert.match(text(refused), /budget exhausted/);
  } finally {
    await client.close();
  }
});

test("a parked acquire is still answered after the client closes stdin", { timeout: 30_000 }, async () => {
  // The slot and its budget event are already debited, so dropping the answer
  // at EOF would spend budget on a request that never goes out.
  const e = tmp();
  const policy = e.policy({ min_interval_s: 1.5, max_wait_s: 30.0 });
  const proc = spawn(process.execPath, [SERVER], { env: stdioEnv(e.state, policy), stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  proc.stdout.on("data", (c: Buffer) => (out += c.toString()));
  const msg = (m: object): string => JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n";
  proc.stdin.write(msg({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }));
  proc.stdin.write(msg({ method: "notifications/initialized" }));
  proc.stdin.write(msg({ id: 2, method: "tools/call", params: { name: "acquire", arguments: { resource: RESOURCE } } }));
  proc.stdin.write(msg({ id: 3, method: "tools/call", params: { name: "acquire", arguments: { resource: RESOURCE } } }));
  proc.stdin.end();
  const code = await new Promise((resolve) => proc.on("exit", resolve));
  assert.equal(code, 0);
  const byId = new Map(out.trim().split("\n").map((l) => JSON.parse(l) as { id: number; result?: Result }).map((m) => [m.id, m]));
  const parked = byId.get(3)?.result;
  assert.ok(parked, `no answer for the parked call: ${out}`);
  assert.equal(parked.isError, undefined, text(parked));
  assert.ok((JSON.parse(text(parked)) as { waited_s: number }).waited_s > 1.0);
});

test("the server's dependency pins equal the root versions these tests resolve", () => {
  const read = (rel: string): Record<string, Record<string, string>> => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
  const root = read("../../package.json")["devDependencies"] ?? {};
  const server = read("../../runtime/mcps/egress-guard/package.json")["dependencies"] ?? {};
  assert.deepEqual(Object.fromEntries(Object.keys(server).map((k) => [k, root[k]])), server);
});
