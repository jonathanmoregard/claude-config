// node --test 'tests/ts/smarthome-ssh*.test.mts'
//
// runtime/mcps/smarthome-ssh/server.mts: which calls reach ssh, with exactly
// which argv and environment (smarthome-ssh-fixtures/cases.json), and what the
// model sees of its output. ssh is a fake that records its argv and env.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { isInside } from "../../runtime/mcps/lib/paths.mts";
import { defaults, policyFile } from "../../runtime/mcps/smarthome-ssh/server.mts";
import { connect, connectWith, textOf } from "./_lib/mcp.mts";

const SERVER = join(import.meta.dirname, "../../runtime/mcps/smarthome-ssh/server.mts");
const FIXTURES = join(import.meta.dirname, "smarthome-ssh-fixtures");
const FAKE_SSH = `#!${process.execPath}\n${readFileSync(join(FIXTURES, "fake-ssh.mjs"), "utf8")}`;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
interface Case {
  name: string;
  args: Record<string, Json>;
  decision: "allow" | "refuse";
  reason?: string[];
  expect?: Record<string, string>;
  policy?: Record<string, Json>;
  config?: Record<string, Json>;
  configText?: string | null;
  knownHosts?: string | null;
  removeAgent?: boolean;
}
interface Table {
  basePolicy: Record<string, Json>;
  baseKnownHosts: string;
  sshArgv: string[];
  expectDefaults: Record<string, string>;
  sshEnv: Record<string, string>;
  cases: Case[];
}
const TABLE = JSON.parse(readFileSync(join(FIXTURES, "cases.json"), "utf8")) as Table;

const root = realpathSync(mkdtempSync(join(tmpdir(), "smarthome-ssh-test-")));
after(() => rmSync(root, { recursive: true, force: true }));

/** $DIR becomes the case's directory; a whole "$X<n>" becomes n x's. */
function subst<T extends Json>(value: T, dir: string): T {
  if (typeof value === "string") {
    const n = /^\$X(\d+)$/.exec(value)?.[1];
    return (n ? "x".repeat(Number(n)) : value.replaceAll("$DIR", dir)) as T;
  }
  if (Array.isArray(value)) return value.map((v) => subst(v, dir)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, subst(v, dir)])) as T;
  return value;
}

interface World {
  dir: string;
  deps: { config: string; runtimeDir: string; home: string };
  calls: () => Array<{ argv: string[]; env: Record<string, string> }>;
}

/** A directory with config.json, known_hosts, the fake ssh and an agent socket under run/. */
function world(c: Partial<Case> = {}): World {
  const dir = mkdtempSync(join(root, "case-"));
  mkdirSync(join(dir, "run"));
  writeFileSync(join(dir, "ssh.mts"), FAKE_SSH, { mode: 0o755 });
  writeFileSync(join(dir, "not-exec"), FAKE_SSH, { mode: 0o644 });
  writeFileSync(join(dir, "elsewhere.sock"), "");
  symlinkSync("../elsewhere.sock", join(dir, "run/escape.sock"));
  if (!c.removeAgent) writeFileSync(join(dir, "run/agent.sock"), "");
  const knownHosts = c.knownHosts === undefined ? TABLE.baseKnownHosts : c.knownHosts;
  if (knownHosts !== null) writeFileSync(join(dir, "known_hosts"), knownHosts);

  const policy: Record<string, Json> = { ...TABLE.basePolicy, ...c.policy };
  for (const [k, v] of Object.entries(policy)) if (v === null) delete policy[k];
  const text = c.configText === undefined ? JSON.stringify(subst({ ...c.config, smarthomeSsh: policy }, dir)) : c.configText;
  if (text !== null) writeFileSync(join(dir, "config.json"), text);

  const log = join(dir, "ssh-calls.jsonl");
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return { dir, deps: { config: join(dir, "config.json"), runtimeDir: join(dir, "run"), home: dir }, calls };
}

describe("cases", { concurrency: 8 }, () => {
  for (const c of TABLE.cases) {
    test(`case: ${c.name}`, async () => {
      const w = world(c);
      const client = await connectWith(SERVER, w.deps);
      try {
        const res = await client.callTool({ name: "ssh", arguments: subst(c.args, w.dir) });
        if (c.decision === "allow") {
          assert.equal(res.isError, undefined, textOf(res));
          const vars = subst({ ...TABLE.expectDefaults, ...c.expect }, w.dir);
          const argv = TABLE.sshArgv.map((a) => subst(a, w.dir).replace(/\{(\w+)\}/g, (_, k: string) => vars[k]!));
          assert.deepEqual(w.calls(), [{ argv, env: subst(TABLE.sshEnv, w.dir) }]);
        } else {
          assert.equal(res.isError, true, textOf(res));
          for (const part of subst(c.reason!, w.dir)) assert.ok(textOf(res).includes(part), `expected ${JSON.stringify(part)} in: ${textOf(res)}`);
          assert.deepEqual(w.calls(), []);
        }
      } finally {
        await client.close();
      }
    });
  }
});

async function call(args: Record<string, Json>, policy: Record<string, Json> = {}) {
  const w = world({ policy });
  const client = await connectWith(SERVER, w.deps);
  try {
    return { w, res: await client.callTool({ name: "ssh", arguments: args }) };
  } finally {
    await client.close();
  }
}

const reply = (r: { stdout?: string; stderr?: string; exit?: number }): string => `reply ${JSON.stringify(r)}`;

test("output: stdout, then stderr, then the exit trailer; a failing command is an error", async () => {
  const { res } = await call({ command: reply({ stdout: "out\n", stderr: "err\n", exit: 3 }) });
  assert.equal(textOf(res), "out\n--- stderr ---\nerr\n--- exit 3 ---");
  assert.equal(res.isError, true);
});

test("output: a success has only stdout and the trailer", async () => {
  const { res } = await call({ command: reply({ stdout: "home-server\n" }) });
  assert.equal(textOf(res), "home-server\n--- exit 0 ---");
  assert.equal(res.isError, undefined);
});

test("output: prefix-shaped secrets are redacted before the model sees them", async () => {
  const token = `ghp_${"a1".repeat(18)}`;
  const { res } = await call({ command: reply({ stdout: `token=${token}\n` }) });
  assert.ok(!textOf(res).includes(token), textOf(res));
  assert.match(textOf(res), /\[REDACTED:github-token:40chars\]/);
});

test("output: cut at outputLimitChars", async () => {
  const { res } = await call({ command: reply({ stdout: "x".repeat(500) }) }, { outputLimitChars: 100 });
  assert.equal(textOf(res), `${"x".repeat(100)}\n[smarthome-ssh] output truncated`);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && alive(pid); i++) await sleep(50);
  return !alive(pid);
}

test("timeout: the local ssh is stopped and the model is told the remote command may still run", async () => {
  const { w, res } = await call({ command: "sleep 30000", timeout: 500 });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /--- timed out ---/);
  assert.match(textOf(res), /remote command may still be running/);
  assert.ok(await gone(Number(readFileSync(join(w.dir, "ssh.pid"), "utf8"))));
});

test("cancel: a cancelled call stops the local ssh", async () => {
  const w = world();
  const client = await connectWith(SERVER, w.deps);
  try {
    const abort = new AbortController();
    const pending = client.callTool({ name: "ssh", arguments: { command: "sleep 30000" } }, { signal: abort.signal });
    const pidFile = join(w.dir, "ssh.pid");
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await sleep(50);
    abort.abort();
    await assert.rejects(pending);
    assert.ok(await gone(Number(readFileSync(pidFile, "utf8"))));
  } finally {
    await client.close();
  }
});

test("shipped config.json: pins home-server as jonathan, with the host key pin outside the repo", () => {
  const configFile = join(dirname(SERVER), "config.json");
  const { smarthomeSsh: p } = policyFile("/run/user/1000").parse(JSON.parse(readFileSync(configFile, "utf8")));
  assert.equal(p.host, "home-server");
  assert.equal(p.user, "jonathan");
  assert.equal(p.identityAgent, "/run/user/1000/gcr/ssh");
  assert.ok(!isInside(resolve(import.meta.dirname, "../.."), resolve(dirname(configFile), p.knownHostsFile)), p.knownHostsFile);
});

test("real entry over stdio: lists exactly the ssh tool and refuses an empty command", async () => {
  const client = await connect([SERVER]);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ["ssh"]);
    const schema = tools[0]!.inputSchema;
    assert.deepEqual(Object.keys(schema.properties ?? {}).sort(), ["command", "timeout"]);
    assert.deepEqual(schema.required, ["command"]);
    assert.equal(schema.additionalProperties, false);
    const res = await client.callTool({ name: "ssh", arguments: { command: "" } });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /command/);
  } finally {
    await client.close();
  }
});

test("the runtime dir comes from the uid, never from XDG_RUNTIME_DIR", () => {
  const before = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = "/tmp/evil-runtime";
  try {
    assert.equal(defaults().runtimeDir, `/run/user/${process.getuid!()}`);
  } finally {
    if (before === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = before;
  }
});
