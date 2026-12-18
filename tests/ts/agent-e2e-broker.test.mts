// node --test tests/ts/agent-e2e-broker.test.mts
//
// Contract tests for the agent-e2e broker. Cases that start a real campaign
// need a user manager that can start a hardened unit and a bubblewrap that can
// build the harness's sandbox; they skip where either is missing (a sandboxed
// session, most CI runners).
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync,
  utimesSync, writeFileSync,
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  Broker, canonical, createServer, HARDENING, HIDDEN, readBeneath, RETAIN_SEC, SCRUB_REPORT_CHARS,
  SCRUB_REPORT_LINES, scrubSection, ScanError, SETUP_BOUND_SEC, SLOT_POLL_SEC, TimeoutExpired, UNIT_PREFIX,
  validateRequest, type Policy,
} from "../../runtime/mcps/agent-e2e-broker/server.mts";

const REPO = new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
const HERE = join(REPO, "runtime/mcps/agent-e2e-broker");
const SERVER = join(HERE, "server.mts");
const HARNESS = join(REPO, "runtime/scripts/agent-e2e/agent_e2e.py");
const REDACTION = join(REPO, "runtime/hooks/secret_redaction.py");
// A stand-in `secret-redact` (the real one is a nixos-config package no CI
// runner has): same contract, finds `sk-ant-` tokens, fails on FAIL-THE-SCAN.
const FAKE_REDACT = join(REPO, "tests/stubs/secret-redact-fake");
const PATH = [FAKE_REDACT, ...(process.env["PATH"] ?? "").split(":").filter(Boolean)];
const POLICY = { path: PATH };
const TOKEN = "sk-ant-oat01-" + "Q".repeat(40);
const HOME = userInfo().homedir;

function which(name: string): string | null {
  for (const dir of PATH) {
    try {
      const p = join(dir, name);
      if (statSync(p).isFile()) return p;
    } catch { /* next */ }
  }
  return null;
}

const FLOCK = which("flock") ?? "flock";

/** Lock PATH from this process: the lock lives as long as the returned fd. */
function hold(path: string): number {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, "w");
  const p = spawnSync(FLOCK, ["-x", "3"], { stdio: ["ignore", "ignore", "pipe", fd] });
  assert.equal(p.status, 0, String(p.stderr));
  return fd;
}

function isLocked(path: string): boolean {
  const p = spawnSync(FLOCK, ["-x", "-n", "-E", "75", path, "true"], { stdio: "ignore" });
  return p.status === 75;
}

function holdAll(paths: readonly string[]): () => void {
  const fds = paths.map(hold);
  return () => { for (const fd of fds.splice(0)) closeSync(fd); };
}

/** chmod every directory back to 0700 (links never followed), then remove. */
function forceRemove(path: string): void {
  const unlock = (dir: string): void => {
    try { chmodSync(dir, 0o700); } catch { return; }
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const p = join(dir, name);
      try { if (lstatSync(p).isDirectory()) unlock(p); } catch { /* gone */ }
    }
  };
  try { if (lstatSync(path).isDirectory()) unlock(path); } catch { return; }
  rmSync(path, { recursive: true, force: true });
}

function glob(root: string, pattern: string): string[] {
  // Each segment is a literal, `*` (one level) or `**` (any depth).
  const segs = pattern.split("/");
  const out: string[] = [];
  const walk = (dir: string, i: number): void => {
    if (i === segs.length) { out.push(dir); return; }
    const seg = segs[i]!;
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    if (seg === "**") {
      walk(dir, i + 1);
      for (const n of names) {
        const p = join(dir, n);
        try { if (lstatSync(p).isDirectory()) walk(p, i); } catch { /* gone */ }
      }
      return;
    }
    const re = new RegExp("^" + seg.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
    for (const n of names) if (re.test(n)) walk(join(dir, n), i + 1);
  };
  walk(root, 0);
  return [...new Set(out)].sort();
}

function mode(path: string): number {
  return lstatSync(path).mode & 0o7777;
}

// ----------------------------------------------------------------- probes

let sandboxOk: [boolean, string] | undefined;
function probeSandbox(): [boolean, string] {
  if (sandboxOk) return sandboxOk;
  const bwrap = which("bwrap");
  if (bwrap === null) return (sandboxOk = [false, "bubblewrap not on PATH"]);
  const p = spawnSync(bwrap, ["--dev-bind", "/", "/", "--ro-bind", HOME, HOME, "--tmpfs", "/tmp", "true"],
    { encoding: "utf8", timeout: 30_000 });
  const last = (p.stderr ?? "").trim().split("\n").at(-1) || "no stderr";
  return (sandboxOk = [p.status === 0,
    `bubblewrap is present but cannot build the harness's sandbox here (restricted user namespaces, or a mount it refuses): ${last}`]);
}

let unitsOk: [boolean, string] | undefined;
function probeUnits(): [boolean, string] {
  // Campaign units use private users, PIDs and mounts; the probe takes the
  // broker's own hardening, so it tracks what campaigns ask for.
  if (unitsOk) return unitsOk;
  const props = [...HARDENING, ...HIDDEN.map((p) => `InaccessiblePaths=-${p}`), `BindReadOnlyPaths=${HOME}`];
  const p = spawnSync("systemd-run", ["--user", "--wait", "--collect", "--quiet",
    ...props.flatMap((prop) => ["-p", prop]), "true"], { encoding: "utf8", timeout: 60_000 });
  const last = (p.stderr ?? "").trim().split("\n").at(-1) || `exit ${p.status}`;
  return (unitsOk = [p.status === 0, `the user manager cannot start a unit with private mounts here: ${last}`]);
}

/** Skip T unless a real campaign can run here. */
function requireCampaigns(t: TestContext): boolean {
  for (const [ok, why] of [probeUnits(), probeSandbox()]) {
    if (!ok) { t.skip(why); return false; }
  }
  return true;
}

// ----------------------------------------------------------------- fixture

type Fx = {
  broker: Broker; tmp: string; origin: string; repo: string; claude: string; state: string; out: string;
  raw: Record<string, unknown>; policy: Policy;
  req: (over?: Record<string, unknown>) => Record<string, unknown>;
  git: (cwd: string, ...argv: string[]) => string;
  reload: () => Policy;
};

function stateRoot(): string {
  // Like the real broker's, outside every sandbox write root when the host
  // allows it; a sandboxed session cannot write ~/.local/state, so its temp dir.
  try {
    mkdirSync(join(HOME, ".local/state"), { recursive: true });
    return mkdtempSync(join(HOME, ".local/state", "agent-e2e-broker-test-"));
  } catch {
    return mkdtempSync(join(tmpdir(), "agent-e2e-broker-test-"));
  }
}

/** A repo with origin/master, a pushed candidate branch, a stub claude. */
function fixture(t: TestContext): Fx {
  for (const root of ["Repos", "worktrees"]) mkdirSync(join(HOME, root), { recursive: true });
  const tmp = mkdtempSync(join(HOME, "worktrees", ".agent-e2e-broker-test-"));
  const state = stateRoot();
  t.after(() => { forceRemove(tmp); forceRemove(state); });
  writeFileSync(join(tmp, "gitconfig"), "[user]\n\tname=t\n\temail=t@t\n[init]\n\tdefaultBranch=master\n");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(tmp, "gitconfig") };
  const git = (cwd: string, ...argv: string[]): string =>
    execFileSync("git", ["-C", cwd, ...argv], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const origin = join(tmp, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin], { env });
  const repo = join(tmp, "repo");
  execFileSync("git", ["clone", "-q", origin, repo], { env, stdio: "ignore" });
  mkdirSync(join(repo, "runtime/scripts/agent-e2e"), { recursive: true });
  copyFileSync(HARNESS, join(repo, "runtime/scripts/agent-e2e/agent_e2e.py"));
  mkdirSync(join(repo, "runtime/hooks"));
  copyFileSync(REDACTION, join(repo, "runtime/hooks/secret_redaction.py"));
  const scen = join(repo, "tests/agent-e2e/demo");
  mkdirSync(scen, { recursive: true });
  writeFileSync(join(scen, "prompt.md"), "say hi\n");
  writeFileSync(join(scen, "setup.sh"), "#!/usr/bin/env bash\n");
  writeFileSync(join(scen, "check.sh"), "#!/usr/bin/env bash\ngrep -q CANDIDATE \"$1/home/.claude/CLAUDE.md\" "
    + "&& { echo cand; exit 0; } || { echo base; exit 1; }\n");
  writeFileSync(join(repo, "runtime/CLAUDE.md"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  git(repo, "push", "-q", "origin", "master");
  git(repo, "switch", "-qc", "feat/x");
  writeFileSync(join(repo, "runtime/CLAUDE.md"), "CANDIDATE\n");
  git(repo, "commit", "-qam", "cand");
  git(repo, "push", "-q", "origin", "feat/x");
  git(repo, "switch", "-q", "master");
  const claude = join(tmp, "claude");
  writeFileSync(claude, "#!/usr/bin/env bash\n"
    + "echo '{\"type\":\"result\",\"result\":\"hi\",\"is_error\":false,\"total_cost_usd\":0.01}'\n");
  chmodSync(claude, 0o755);
  const broker = new Broker();
  broker.protocol = "file";
  const raw: Record<string, unknown> = {
    version: 1, remoteUrl: `file://${origin}`, stateDir: `${state}/broker`,
    harness: "runtime/scripts/agent-e2e/agent_e2e.py", scenarioRoot: "tests/agent-e2e",
    claudeExecutable: claude, path: PATH, models: ["haiku", "sonnet"], maxSamples: 2, maxJobs: 2,
    maxBudgetUsd: 3.0, maxTimeoutSec: 900, maxCallSec: 3600, outputLimitChars: 20000, readOnlyPaths: [],
    maxCampaigns: 2, maxQueueSec: 3,
  };
  broker.loadConfig = () => ({ agentE2eBroker: { ...raw } });
  const fx: Fx = {
    broker, tmp, origin, repo, claude, state, out: join(state, "broker/campaigns"), raw, git,
    policy: broker.loadPolicy({ agentE2eBroker: { ...raw } }),
    req: (over = {}) => ({ scenario: "demo", old_ref: "origin/master", new_ref: "origin/feat/x", model: "haiku", ...over }),
    reload: () => (fx.policy = broker.loadPolicy({ agentE2eBroker: { ...raw } })),
  };
  return fx;
}

function pushScript(fx: Fx, branch: string, name: string, body: string, replace = false): string {
  fx.git(fx.repo, "switch", "-qc", branch);
  const script = join(fx.repo, "tests/agent-e2e/demo", name);
  writeFileSync(script, replace ? body : "#!/usr/bin/env bash\n" + body + readFileSync(script, "utf8"));
  fx.git(fx.repo, "commit", "-qam", branch);
  fx.git(fx.repo, "push", "-q", "origin", branch);
  fx.git(fx.repo, "switch", "-q", "master");
  return `origin/${branch}`;
}

function setupLog(fx: Fx): string {
  const logs = glob(fx.out, "*/out/runs/demo/new/1/setup.log");
  assert.equal(logs.length, 1, logs.join(", "));
  return readFileSync(logs[0]!, "utf8");
}

// ----------------------------------------------------------------- SDK surface

async function connect(broker: Broker): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(broker).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

test("the e2e stub serves exactly the tool definition the server lists", async () => {
  const client = await connect(new Broker());
  const { tools } = await client.listTools();
  const stub: unknown = JSON.parse(readFileSync(new URL("../agent-e2e/_lib/agent_e2e_broker_tool.json", import.meta.url), "utf8"));
  assert.deepEqual(JSON.parse(JSON.stringify(tools)), [stub]);
});

test("the run schema is strict and mirrors the old one", async () => {
  const client = await connect(new Broker());
  const [tool] = (await client.listTools()).tools;
  assert.equal(tool?.name, "run");
  const schema = tool?.inputSchema as { required?: string[]; additionalProperties?: boolean; properties?: Record<string, { type?: string }> };
  assert.deepEqual(schema.required, ["scenario", "old_ref", "new_ref", "model"]);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.fromEntries(Object.entries(schema.properties ?? {}).map(([k, v]) => [k, v.type])), {
    scenario: "string", old_ref: "string", new_ref: "string", model: "string",
    n: "integer", jobs: "integer", budget_usd: "number", timeout_sec: "integer",
  });
});

test("out-of-domain arguments never reach the campaign", async () => {
  const broker = new Broker();
  const seen: unknown[] = [];
  broker.toolRun = async (args) => (seen.push(args), "ran");
  const client = await connect(broker);
  const base = { scenario: "demo", old_ref: "origin/master", new_ref: "origin/feat/x", model: "haiku" };
  for (const args of [{ ...base, command: "x" }, { ...base, n: "2" }, { ...base, n: 1.5 }, { ...base, n: true },
    { ...base, budget_usd: "1" }, { scenario: "demo" }]) {
    const res = await client.callTool({ name: "run", arguments: args });
    assert.equal(res.isError, true, JSON.stringify(args));
  }
  assert.deepEqual(seen, []);
  const ok = await client.callTool({ name: "run", arguments: base });
  assert.deepEqual(ok.content, [{ type: "text", text: "ran" }]);
  assert.deepEqual(seen, [base]);
});

test("a refusal comes back as a tool error prefixed ERROR:", async () => {
  const broker = new Broker();
  broker.toolRun = async () => { throw new Error("model must be one of: haiku, sonnet"); };
  const client = await connect(broker);
  const res = await client.callTool({ name: "run", arguments: { scenario: "demo", old_ref: "origin/master", new_ref: "origin/x", model: "opus" } });
  assert.equal(res.isError, true);
  assert.deepEqual(res.content, [{ type: "text", text: "ERROR: model must be one of: haiku, sonnet" }]);
});

test("a client cancel stops a queued call and frees its slot", async (t) => {
  const fx = fixture(t);
  fx.raw["maxQueueSec"] = 120;
  const release = holdAll(fx.policy.slots);
  let settled: Promise<string> | undefined;
  const real = fx.broker.toolRun.bind(fx.broker);
  fx.broker.toolRun = (args, signal) => (settled = real(args, signal));
  const client = await connect(fx.broker);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), (SLOT_POLL_SEC + 0.5) * 1000);
  const t0 = performance.now();
  await assert.rejects(client.callTool({ name: "run", arguments: fx.req() }, { signal: ac.signal }));
  assert.ok(settled);
  await assert.rejects(settled, /cancelled while waiting for a campaign slot/);
  assert.ok(performance.now() - t0 < 30_000);
  release();
  for (const slot of fx.policy.slots) assert.equal(isLocked(slot), false, slot);
});

test("lists run over stdio to an SDK client", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER] });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  try {
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), ["run"]);
  } finally {
    await client.close();
  }
});

test("the server's dependency pins equal the root versions these tests resolve", () => {
  const read = (rel: string): Record<string, Record<string, string>> => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
  const root = read("../../package.json")["devDependencies"] ?? {};
  const server = read("../../runtime/mcps/agent-e2e-broker/package.json")["dependencies"] ?? {};
  assert.deepEqual(Object.fromEntries(Object.keys(server).map((k) => [k, root[k]])), server);
});

// ----------------------------------------------------------------- scrub

// The broker scrubs campaign runs itself: a SIGKILLed unit (cancel,
// RuntimeMaxSec, a broker that exits) never reaches the harness's own scrub.
function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-e2e-broker-scrub-"));
  t.after(() => forceRemove(dir));
  return dir;
}

function runTree(runs: string): string {
  const home = join(runs, "sc/new/1/home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude.json"), "s\n");
  symlinkSync("/etc/hostname", join(home, ".claude/.credentials.json"));
  writeFileSync(join(home, "notes.md"), "keep\n");
  return home;
}

function campaignDir(root: string, name: string, runs = true): string {
  const campaign = join(root, name);
  mkdirSync(join(campaign, "out"), { recursive: true });
  return runs ? runTree(join(campaign, "out/runs")) : campaign;
}

function lockedDirs(home: string, n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const d = join(home, `.ssh/k_${i}`);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "f"), "s\n");
    chmodSync(d, 0o000);
    out.push(d);
  }
  return out;
}

function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const n of readdirSync(d)) {
      out.push(n);
      const p = join(d, n);
      if (lstatSync(p).isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out.sort();
}

test("the scrubber is the deployed harness", () => {
  assert.equal(realpathSync(new Broker().scrubber), realpathSync(HARNESS));
});

test("scrubs the runs a killed unit left", async (t) => {
  const tmp = scratch(t);
  const home = runTree(join(tmp, "runs"));
  assert.equal(await new Broker().scrubRuns(POLICY, join(tmp, "runs")), "");
  assert.deepEqual(tree(home), [".claude", "notes.md"]);
});

test("a missing runs dir is not an error", async (t) => {
  assert.equal(await new Broker().scrubRuns(POLICY, join(scratch(t), "runs")), "");
});

test("a link at runs is refused, not followed", async (t) => {
  const tmp = scratch(t);
  const home = runTree(join(tmp, "decoy"));
  symlinkSync(join(tmp, "decoy"), join(tmp, "runs"));
  const report = await new Broker().scrubRuns(POLICY, join(tmp, "runs"));
  assert.doesNotMatch(report, /Traceback/);
  assert.ok(report.includes(`${join(tmp, "runs")}: [Errno 20] Not a directory`), report);
  assert.ok(statSync(join(home, ".claude.json")).isFile());
});

test("the logs outside runs are redacted once the unit stopped", async (t) => {
  const campaign = join(scratch(t), "c");
  mkdirSync(join(campaign, "out/runs"), { recursive: true });
  writeFileSync(join(campaign, "harness.out"), `new#1 PASS saw ${TOKEN}\n`);
  writeFileSync(join(campaign, "harness.err"), "FAIL-THE-SCAN\n");
  const report = await new Broker().scrubStopped(POLICY, campaign);
  const out = readFileSync(join(campaign, "harness.out"), "utf8");
  assert.ok(!out.includes(TOKEN));
  assert.ok(out.includes("[REDACTED:anthropic-token:"));
  assert.ok(readFileSync(join(campaign, "harness.err"), "utf8").startsWith("[agent-e2e-broker] withheld: not scanned for secrets"));
  assert.ok(report.includes("harness.err: withheld, not scanned"), report);
  assert.equal(existsSync(join(campaign, "scrubbed")), false);
});

test("a scrub that dies locks runs until a later one completes", async (t) => {
  const tmp = scratch(t);
  const home = runTree(join(tmp, "runs"));
  const hang = join(tmp, "hang.py");
  writeFileSync(hang, "import time\ntime.sleep(30)\n");
  const broker = new Broker();
  const real = broker.scrubber;
  broker.scrubber = hang;
  broker.scrubTimeoutSec = 1;
  const report = await broker.scrubRuns(POLICY, join(tmp, "runs"));
  assert.ok(report.includes("locked (mode 000) until a later scrub completes"), report);
  assert.equal(mode(join(tmp, "runs")), 0);
  broker.scrubber = real;
  broker.scrubTimeoutSec = 600;
  assert.equal(await broker.scrubRuns(POLICY, join(tmp, "runs")), "");
  assert.equal(mode(join(tmp, "runs")), 0o700);
  assert.equal(existsSync(join(home, ".claude.json")), false);
});

test("prune removes an expired campaign the scrub could not clean, following no link", (t) => {
  const tmp = scratch(t);
  const home = campaignDir(tmp, "c-old");
  lockedDirs(home, 2);
  const outside = join(tmp, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "keep\n");
  chmodSync(outside, 0o500);
  symlinkSync(outside, join(home, "link"));
  const old = Date.now() / 1000 - RETAIN_SEC - 60;
  utimesSync(join(tmp, "c-old"), old, old);
  new Broker().prune(tmp);
  assert.equal(existsSync(join(tmp, "c-old")), false);
  assert.equal(mode(outside), 0o500, "followed a link");
  chmodSync(outside, 0o700);
});

test("prune keeps a campaign younger than the retention", (t) => {
  const tmp = scratch(t);
  campaignDir(tmp, "c-new");
  new Broker().prune(tmp);
  assert.ok(existsSync(join(tmp, "c-new")));
});

test("the scrub section is capped", () => {
  const section = scrubSection("a".repeat(SCRUB_REPORT_CHARS), "b".repeat(100), "");
  assert.equal(section.length, SCRUB_REPORT_CHARS + "\n[agent-e2e-broker] scrub reports cut".length);
  assert.ok(section.endsWith("scrub reports cut"));
  assert.equal(scrubSection("", "x"), "x");
});

test("the sweep scrubs settled campaigns once and leaves the rest", async (t) => {
  const broker = new Broker();
  const asked: string[] = [];
  broker.unitState = async (_policy, unit) => (asked.push(unit), unit.endsWith("done") ? "inactive" : "active");
  const root = scratch(t);
  const done = campaignDir(root, "c-done");
  const live = campaignDir(root, "c-live");
  const setup = campaignDir(root, "c-setup-done", false);
  const mine = campaignDir(root, "c-mine-done");
  assert.equal(await broker.scrubSettled(POLICY, root, join(root, "c-mine-done")), "");
  assert.equal(existsSync(join(done, ".claude.json")), false);
  assert.ok(existsSync(join(root, "c-done/scrubbed")));
  assert.ok(existsSync(join(live, ".claude.json")));
  assert.ok(existsSync(join(mine, ".claude.json")));
  assert.equal(existsSync(join(setup, "scrubbed")), false);
  asked.length = 0;
  await broker.scrubSettled(POLICY, root, join(root, "c-mine-done"));
  assert.ok(!asked.includes(UNIT_PREFIX + "c-done"));
});

test("the sweep reports a failed probe instead of skipping silently", async (t) => {
  const broker = new Broker();
  broker.unitState = async () => { throw new Error("no bus"); };
  const tmp = scratch(t);
  const home = campaignDir(tmp, "c-done");
  assert.match(await broker.scrubSettled(POLICY, tmp, join(tmp, "x")), /no bus/);
  assert.ok(existsSync(join(home, ".claude.json")));
});

test("the probe asks the user manager's environment", async () => {
  const broker = new Broker();
  const seen: Record<string, string>[] = [];
  const real = broker.run.bind(broker);
  broker.run = (_argv, opts) => (seen.push(opts.env ?? {}), real(["true"], opts));
  assert.equal(await broker.unitState({ path: PATH }, "x"), "");
  assert.equal(seen[0]?.["XDG_RUNTIME_DIR"], `/run/user/${process.getuid?.()}`);
});

test("the probe raises when systemctl fails", async () => {
  const broker = new Broker();
  const real = broker.run.bind(broker);
  broker.run = (_argv, opts) => real(["false"], opts);
  await assert.rejects(broker.unitState({ path: PATH }, "x"), /systemctl exit 1/);
});

test("a failed mark is reported, not raised", async (t) => {
  const broker = new Broker();
  broker.unitState = async () => "inactive";
  const tmp = scratch(t);
  const home = campaignDir(tmp, "c-done");
  chmodSync(join(tmp, "c-done"), 0o500);
  try {
    assert.match(await broker.scrubSettled(POLICY, tmp, join(tmp, "x")), /could not mark c-done/);
    assert.match(await broker.scrubAfterUnit(POLICY, join(tmp, "c-done")), /could not mark c-done/);
  } finally {
    chmodSync(join(tmp, "c-done"), 0o700);
  }
  assert.equal(existsSync(join(home, ".claude.json")), false);
  assert.equal(existsSync(join(tmp, "c-done/scrubbed")), false);
});

test("the post-unit scrub marks only a stopped unit", async (t) => {
  const broken = async (): Promise<string> => { throw new Error("no bus"); };
  const cases: [string | (() => Promise<string>), boolean, string | null][] = [
    ["inactive", true, null], ["failed", true, null], ["active", false, "still active"],
    ["deactivating", false, "still deactivating"], [broken, false, "no bus"]];
  for (const [state, marked, said] of cases) {
    await t.test(typeof state === "string" ? state : "probe fails", async (st) => {
      const broker = new Broker();
      broker.unitState = typeof state === "string" ? async () => state : state;
      const tmp = scratch(st);
      const home = campaignDir(tmp, "c");
      const report = await broker.scrubAfterUnit(POLICY, join(tmp, "c"));
      assert.equal(existsSync(join(home, ".claude.json")), false, "scrub skipped");
      assert.equal(existsSync(join(tmp, "c/scrubbed")), marked);
      if (said) assert.ok(report.includes(said), report);
      else assert.equal(report, "");
    });
  }
});

test("the post-unit scrub asks systemd before it scrubs", async (t) => {
  // The unit is still running when asked and stops during the scrub, after
  // writing into a run the scrub already walked: a probe taken after the
  // scrub would read "inactive" and mark a dirty campaign.
  const broker = new Broker();
  const states = ["active"];
  broker.unitState = async () => states.at(-1)!;
  const real = broker.scrubRuns.bind(broker);
  broker.scrubRuns = async (policy, runs) => {
    const report = await real(policy, runs);
    writeFileSync(join(runs, "sc/new/1/home/.claude.json"), "s\n");
    states.push("inactive");
    return report;
  };
  const tmp = scratch(t);
  campaignDir(tmp, "c");
  assert.match(await broker.scrubAfterUnit(POLICY, join(tmp, "c")), /still active/);
  assert.equal(existsSync(join(tmp, "c/scrubbed")), false);
});

test("a dirty campaign is reported in full once, then in one line", async (t) => {
  const broker = new Broker();
  broker.unitState = async () => "inactive";
  const tmp = scratch(t);
  const home = campaignDir(tmp, "c-done");
  const locked = lockedDirs(home, 1);
  let first: string, again: string;
  try {
    first = await broker.scrubSettled(POLICY, tmp, join(tmp, "x"));
    again = await broker.scrubSettled(POLICY, tmp, join(tmp, "x"));
  } finally {
    for (const d of locked) chmodSync(d, 0o700);
  }
  assert.ok(first.includes("k_0"), first);
  assert.equal(again.split("\n").length, 1, again);
  assert.ok(again.includes("as reported before"));
  assert.equal(existsSync(join(tmp, "c-done/scrubbed")), false);
});

test("a scrub report names a bounded number of entries", async (t) => {
  const tmp = scratch(t);
  const home = runTree(join(tmp, "runs"));
  const locked = lockedDirs(home, 30);
  let report: string;
  try {
    report = await new Broker().scrubRuns(POLICY, join(tmp, "runs"));
  } finally {
    for (const d of locked) chmodSync(d, 0o700);
  }
  const lines = report.split("\n");
  assert.equal(lines.length, 1 + SCRUB_REPORT_LINES + 1, report);
  assert.match(lines.at(-1)!, /^\.\.\. \d+ more; `scrub /);
  assert.ok(report.replaceAll(tmp, "").split("k_").length - 1 < 30, report);
});

// ----------------------------------------------------------------- reading the run dir

test("a run file is read through no symlink", (t) => {
  const tmp = scratch(t);
  mkdirSync(join(tmp, "runs/a"), { recursive: true });
  writeFileSync(join(tmp, "canary"), "CANARY-OUTSIDE-RUN-DIR\n");
  symlinkSync(join(tmp, "canary"), join(tmp, "runs/a/final.txt"));
  symlinkSync(join(tmp, "runs/a"), join(tmp, "runs/b"));
  assert.doesNotMatch(readBeneath(tmp, "runs/a/final.txt"), /CANARY/);
  assert.doesNotMatch(readBeneath(tmp, "runs/b/final.txt"), /CANARY/);
  writeFileSync(join(tmp, "runs/a/ok.txt"), "fine\n");
  assert.equal(readBeneath(tmp, "runs/a/ok.txt"), "fine\n");
  assert.equal(readBeneath(tmp, "runs/a/absent.txt"), "");
});

test("a huge run file is read bounded, from its tail", (t) => {
  const tmp = scratch(t);
  const big = join(tmp, "final.txt");
  writeFileSync(big, "");
  truncateSync(big, 3 * 1024 ** 3);
  writeFileSync(big, "TAIL", { flag: "a" });
  const tail = readBeneath(tmp, "final.txt");
  assert.equal(Buffer.byteLength(tail), 256 * 1024);
  assert.ok(tail.endsWith("TAIL"));
  assert.equal(Buffer.byteLength(readBeneath(tmp, "final.txt", 4096, false)), 4096);
});

test("a fifo in the run dir does not block", (t) => {
  const tmp = scratch(t);
  execFileSync("mkfifo", [join(tmp, "final.txt")]);
  assert.equal(readBeneath(tmp, "final.txt"), "[final.txt: not a regular file; not read]");
});

// ----------------------------------------------------------------- killed campaigns

test("a campaign killed mid-run is scrubbed by the broker", async (t) => {
  // The stub plants account material in its staged HOME and hangs; the
  // campaign is then stopped the way a cancel stops it (SIGTERM to the
  // supervisor, which stops the unit with SIGKILL), so the harness's own
  // per-run scrub never runs. Only the broker's scrub can remove it.
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  writeFileSync(fx.claude, "#!/usr/bin/env bash\necho s > \"$HOME/.claude.json\"\ntouch \"$E2E_RUN/planted\"\nsleep 300\n");
  const ac = new AbortController();
  const stopOncePlanted = async (): Promise<void> => {
    const deadline = performance.now() + 120_000;
    while (performance.now() < deadline) {
      if (glob(fx.out, "*/out/runs/*/*/*/planted").length) { ac.abort(); return; }
      await sleep(500);
    }
  };
  void stopOncePlanted();
  await fx.broker.toolRun(fx.req({ n: 1 }), ac.signal);
  assert.ok(glob(fx.out, "*/out/runs/*/*/*/planted").length, "stub never ran");
  assert.deepEqual(glob(fx.out, "*/out/runs/**/.claude.json"), []);
  assert.ok(glob(fx.out, "*/scrubbed").length, "clean campaign left unmarked");
});

test("scrub and sweep reports lead the response", async (t) => {
  // The stub leaves an entry the scrub cannot remove, and an earlier campaign
  // whose unit has stopped waits for the sweep; both reports must come before
  // the header lines a truncated response still carries.
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  writeFileSync(fx.claude, "#!/usr/bin/env bash\nmkdir -p \"$HOME/.ssh/l\"; touch \"$HOME/.ssh/l/k\"\n"
    + "chmod 000 \"$HOME/.ssh/l\"\n"
    + "echo '{\"type\":\"result\",\"result\":\"hi\",\"is_error\":false,\"total_cost_usd\":0.01}'\n");
  for (const d of [fx.policy.stateDir, fx.out]) { mkdirSync(d, { recursive: true, mode: 0o700 }); chmodSync(d, 0o700); }
  const settled = join(fx.out, "00-settled");
  mkdirSync(join(settled, "out/runs/sc/new/1/home/.ssh/l"), { recursive: true });
  writeFileSync(join(settled, "out/runs/sc/new/1/home/.claude.json"), "s\n");
  chmodSync(join(settled, "out/runs/sc/new/1/home/.ssh/l"), 0o000);
  const real = fx.broker.unitState.bind(fx.broker);
  fx.broker.unitState = (policy, unit) => (unit.endsWith("00-settled") ? Promise.resolve("inactive") : real(policy, unit));
  let text: string;
  try {
    text = await fx.broker.toolRun(fx.req({ n: 1 }));
  } finally {
    for (const lock of glob(fx.out, "*/out/runs/**/.ssh/l")) chmodSync(lock, 0o700);
  }
  const head = text.split("harness = origin/master")[0]!;
  assert.ok(head.includes("00-settled/out/runs incomplete"), head);
  const own = readdirSync(fx.out).filter((n) => n !== "00-settled");
  assert.equal(own.length, 1);
  assert.ok(head.includes(`${join(fx.out, own[0]!)}/out/runs incomplete`), head);
  assert.equal(existsSync(join(settled, "out/runs/sc/new/1/home/.claude.json")), false);
});

test("many unremovable entries leave the verdicts in the response", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  writeFileSync(fx.claude, "#!/usr/bin/env bash\nfor i in $(seq 1 150); do d=\"$HOME/.ssh/k_$i\"; "
    + "mkdir -p \"$d\"; touch \"$d/f\"; chmod 000 \"$d\"; done\n"
    + "echo '{\"type\":\"result\",\"result\":\"hi\",\"is_error\":false,\"total_cost_usd\":0.01}'\n");
  let text: string;
  try {
    text = await fx.broker.toolRun(fx.req({ n: 1 }));
  } finally {
    for (const d of glob(fx.out, "*/out/runs/**/.ssh/k_*")) chmodSync(d, 0o700);
  }
  assert.ok(text.includes("harness = origin/master"));
  assert.ok(text.includes("--- per run ---"));
  assert.match(text, /\n- new#1 PASS /);
  assert.ok(text.includes("more; `scrub"));
});

// ----------------------------------------------------------------- validation

test("rejects unknown fields and bad values", (t) => {
  const fx = fixture(t);
  const bad: Record<string, unknown>[] = [
    { command: "x" }, { scenario: "../etc" }, { scenario: "Demo" }, { scenario: "demo\n" },
    { old_ref: "master" }, { old_ref: "origin/../x" }, { old_ref: "origin/a//b" }, { old_ref: "origin/x.lock" },
    { old_ref: "origin/x/" }, { old_ref: "origin/x." }, { old_ref: "A".repeat(40) },
    { new_ref: "--upload-pack=x" }, { new_ref: "HEAD" }, { model: "opus" }, { n: 3 }, { n: true }, { n: 1.5 },
    { jobs: 0 }, { budget_usd: 3.5 }, { budget_usd: 0 }, { budget_usd: true }, { timeout_sec: 901 },
  ];
  for (const over of bad) assert.throws(() => validateRequest(fx.req(over), fx.policy), Error, JSON.stringify(over));
  assert.throws(() => validateRequest(fx.req({ model: "opus" }), fx.policy), /^Error: model must be one of: haiku, sonnet$/);
  assert.throws(() => validateRequest(fx.req({ n: 3 }), fx.policy), /^Error: n must be an integer between 1 and 2$/);
  assert.throws(() => validateRequest(fx.req({ budget_usd: 3.5 }), fx.policy), /^Error: budget_usd must be in \(0, 3\]$/);
  assert.throws(() => validateRequest(fx.req({ command: "x", a: 1 }), fx.policy), /^Error: unexpected fields: a, command$/);
  const ok = validateRequest(fx.req({ old_ref: "a".repeat(40), n: 2, jobs: 2, budget_usd: 0.5 }), fx.policy);
  assert.deepEqual(ok, { scenario: "demo", old_ref: "a".repeat(40), new_ref: "origin/feat/x", model: "haiku",
    n: 2, jobs: 2, timeout: 900, budget: 0.5, callTimeout: Math.ceil((2 * 2) / 2) * 900 + 120 });
});

test("bounds the whole call's wall time", (t) => {
  const fx = fixture(t);
  validateRequest(fx.req({ n: 2, jobs: 1, timeout_sec: 900 }), fx.policy);
  fx.raw["maxCallSec"] = 1800;
  const policy = fx.broker.loadPolicy({ agentE2eBroker: fx.raw });
  assert.throws(() => validateRequest(fx.req({ n: 2, jobs: 1, timeout_sec: 900 }), policy),
    /worst-case wall time 3600s \(2 arms x n=2 \/ jobs=1 x 900s\) exceeds 1800s; lower n or timeout_sec/);
});

function shippedPolicy(): Policy {
  return new Broker().loadPolicy(JSON.parse(readFileSync(join(HERE, "config.json"), "utf8")));
}

test("the client timeout covers the queue wait plus the longest call", () => {
  const policy = shippedPolicy();
  const servers = JSON.parse(readFileSync(join(REPO, "runtime/mcp-servers.json"), "utf8"));
  const timeoutMs: number = servers["agent_e2e_broker"]["timeout"];
  // Queue + mirror wait share maxQueueSec; then setup at its worst; then the
  // run's call timeout (worst + 120), the +60 on top and its 10s TERM grace.
  const need = policy.maxQueueSec + SETUP_BOUND_SEC + policy.maxCallSec + 120 + 60 + 10;
  assert.ok(timeoutMs >= need * 1000, `${timeoutMs} < ${need * 1000}`);
});

// The keys a broker accepted before campaign slots. A broker already running in
// an open session re-reads config.json on every call and refuses unknown keys,
// and the deploy rewrites that file in place: a key outside this set fails
// every call of every such session until its MCP server restarts. New policy
// keys therefore stay optional, with in-code defaults.
const PRE_SLOT_POLICY_KEYS = ["version", "remoteUrl", "stateDir", "harness", "scenarioRoot", "claudeExecutable",
  "path", "models", "maxSamples", "maxJobs", "maxBudgetUsd", "maxTimeoutSec", "maxCallSec", "outputLimitChars",
  "readOnlyPaths"];

test("the shipped config adds no key an older broker rejects", () => {
  const raw = JSON.parse(readFileSync(join(HERE, "config.json"), "utf8"))["agentE2eBroker"];
  for (const key of Object.keys(raw)) assert.ok(PRE_SLOT_POLICY_KEYS.includes(key), key);
});

test("queue limits default when absent and are checked when present", (t) => {
  const fx = fixture(t);
  const raw = Object.fromEntries(Object.entries(fx.raw).filter(([k]) => k !== "maxCampaigns" && k !== "maxQueueSec"));
  const policy = fx.broker.loadPolicy({ agentE2eBroker: raw });
  assert.deepEqual([policy.slots.length, policy.maxQueueSec], [3, 1800]);
  for (const key of ["maxCampaigns", "maxQueueSec"]) {
    for (const bad of [0, -1, true, "3", 1.5]) {
      assert.throws(() => fx.broker.loadPolicy({ agentE2eBroker: { ...raw, [key]: bad } }),
        new RegExp(`policy ${key} must be a positive integer`), `${key}=${String(bad)}`);
    }
  }
});

test("the shipped config names paths of this repo", () => {
  const policy = shippedPolicy();
  assert.ok(statSync(join(REPO, policy.harness)).isFile(), policy.harness);
  assert.ok(statSync(join(REPO, policy.scenarioRoot)).isDirectory(), policy.scenarioRoot);
});

test("the shipped broker state is outside every sandbox write root", () => {
  const policy = shippedPolicy();
  const settings = JSON.parse(readFileSync(join(REPO, "runtime/settings.json"), "utf8"));
  const perms = settings["permissions"];
  const writable: string[] = [...settings["sandbox"]["filesystem"]["allowWrite"], ...(perms["additionalDirectories"] ?? []), "/tmp",
    ...(perms["allow"] as string[]).filter((r) => r.startsWith("Edit(") || r.startsWith("Write(")).map((r) => r.slice(r.indexOf("(") + 1, -1))];
  const expand = (e: string): string => {
    let p = e.startsWith("//") ? e.slice(1) : e;
    if (p === "~" || p.startsWith("~/")) p = HOME + p.slice(1);
    if (p.endsWith("/**")) p = p.slice(0, -3);
    try { return realpathSync(p); } catch { return p; }
  };
  const roots = new Set(writable.map(expand));
  const state: Record<string, string> = { stateDir: policy.stateDir, mirror: policy.mirror, lock: policy.lock, campaigns: policy.campaigns };
  for (const [key, path] of Object.entries(state)) {
    for (const root of roots) assert.ok(!(path === root || path.startsWith(root.replace(/\/$/, "") + "/")), `${key} ${path} under ${root}`);
  }
  assert.ok(policy.remoteUrl.startsWith("https://"));
});

test("the policy rejects unknown keys and refuses a broken config file", (t) => {
  const fx = fixture(t);
  assert.throws(() => fx.broker.loadPolicy({ agentE2eBroker: { ...fx.raw, extra: 1 } }), /policy has unknown keys: extra/);
  assert.throws(() => fx.broker.loadPolicy({ other: {} }), /policy must contain an agentE2eBroker object/);
  const { version: _v, ...noVersion } = fx.raw;
  assert.throws(() => fx.broker.loadPolicy({ agentE2eBroker: noVersion }), /policy is missing keys: version/);
  const broker = new Broker();
  broker.configPath = join(fx.tmp, "absent.json");
  assert.throws(() => broker.loadConfig(), /^Error: BROKEN safety boundary: broker config is unreadable: /);
});

test("the policy's paths and remote are checked", (t) => {
  const fx = fixture(t);
  const cases: [string, unknown][] = [
    ["stateDir", join(HOME, "worktrees/mirror")], ["stateDir", join(HOME, "Repos")], ["stateDir", "state"],
    ["remoteUrl", "ext::sh -c touch% /tmp/x"], ["remoteUrl", `file://${fx.origin} --upload-pack=x`],
    ["readOnlyPaths", [fx.state]], ["readOnlyPaths", [5]], ["path", ["relative"]], ["path", ["/a:b"]],
    ["harness", "/abs"], ["scenarioRoot", "a/../b"], ["models", ["Opus"]], ["maxBudgetUsd", true],
    ["claudeExecutable", "claude"], ["version", 2],
  ];
  for (const [key, bad] of cases) {
    assert.throws(() => fx.broker.loadPolicy({ agentE2eBroker: { ...fx.raw, [key]: bad } }), Error, `${key}=${JSON.stringify(bad)}`);
  }
  // https is the only remote protocol the real broker takes.
  assert.throws(() => new Broker().loadPolicy({ agentE2eBroker: fx.raw }), /policy remoteUrl must be a plain https:\/\/ URL/);
});

test("a read-only path is a plain directory under ~/Repos or ~/worktrees, outside git", (t) => {
  const fx = fixture(t);
  const ok = join(fx.tmp, "plain");
  mkdirSync(ok);
  const [real, ident] = canonical(ok, HOME);
  assert.equal(real, realpathSync(ok));
  const st = lstatSync(ok, { bigint: true });
  assert.equal(ident, `${st.dev}:${st.ino}`);
  symlinkSync(ok, join(fx.tmp, "link"));
  assert.throws(() => canonical(join(fx.tmp, "link"), HOME), /is not a directory \(a symlink is refused\)/);
  assert.equal(canonical(join(fx.repo, "runtime"), HOME)[0], realpathSync(join(fx.repo, "runtime"))); // a work tree is fine
  assert.throws(() => canonical(join(fx.repo, ".git/refs"), HOME), /is inside a git directory/);
  assert.throws(() => canonical(join(fx.origin, "refs"), HOME), /is inside a git directory/);
  assert.throws(() => canonical(join(fx.tmp, "absent"), HOME), /does not exist/);
  assert.throws(() => canonical(`${fx.tmp}/../x`, HOME), /must be an absolute path without '\.\.'/);
  mkdirSync(join(fx.tmp, "sp ace"));
  assert.throws(() => canonical(join(fx.tmp, "sp ace"), HOME), /has characters other than/);
  assert.throws(() => canonical(fx.state, HOME), /is not inside ~\/Repos or ~\/worktrees/);
  // An absent read-only path is skipped; a present one is pinned by inode.
  fx.raw["readOnlyPaths"] = [join(fx.tmp, "absent"), ok];
  assert.deepEqual(fx.reload().readOnlyPaths, [[real, ident]]);
});

// ----------------------------------------------------------------- refs

test("an unpushed commit is refused", async (t) => {
  const fx = fixture(t);
  fx.git(fx.repo, "switch", "-qc", "local");
  writeFileSync(join(fx.repo, "runtime/CLAUDE.md"), "local\n");
  fx.git(fx.repo, "commit", "-qam", "local");
  const sha = fx.git(fx.repo, "rev-parse", "HEAD");
  fx.git(fx.repo, "switch", "-q", "master");
  await fx.broker.updateMirror(fx.policy);
  await assert.rejects(fx.broker.resolve(fx.policy, sha), /not a commit on origin/);
});

test("a missing branch is refused", async (t) => {
  const fx = fixture(t);
  await fx.broker.updateMirror(fx.policy);
  await assert.rejects(fx.broker.resolve(fx.policy, "origin/nope"), /does not exist/);
  assert.equal(await fx.broker.resolve(fx.policy, "origin/feat/x"), fx.git(fx.repo, "rev-parse", "origin/feat/x"));
});

test("a commit no origin branch holds is refused", async (t) => {
  const fx = fixture(t);
  fx.git(fx.repo, "switch", "-qc", "gone");
  writeFileSync(join(fx.repo, "runtime/CLAUDE.md"), "gone\n");
  fx.git(fx.repo, "commit", "-qam", "gone");
  const sha = fx.git(fx.repo, "rev-parse", "HEAD");
  fx.git(fx.repo, "push", "-q", "origin", "gone");
  await fx.broker.updateMirror(fx.policy);
  fx.git(fx.repo, "push", "-q", "origin", ":gone");
  await fx.broker.updateMirror(fx.policy);
  await assert.rejects(fx.broker.resolve(fx.policy, sha), /not reachable from any origin branch; push it first/);
});

test("the harness comes from origin/master, not the working tree", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  fx.git(fx.repo, "switch", "-q", "feat/x");
  writeFileSync(join(fx.repo, "runtime/scripts/agent-e2e/agent_e2e.py"), "print('planted')\n");
  const text = await fx.broker.toolRun(fx.req());
  assert.doesNotMatch(text, /planted/);
  assert.match(text, /\| new \| .* \| 1 \| 0 \| 0 \|/);
  assert.ok(text.includes(`harness = origin/master = ${fx.git(fx.repo, "rev-parse", "origin/master")}`));
});

// ----------------------------------------------------------------- runs, slots, locks

test("runs old vs new from pushed refs", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  const text = await fx.broker.toolRun(fx.req());
  assert.ok(text.includes("harness exit 0"), text);
  assert.match(text, /\| old \| .* \| 0 \| 1 \| 0 \|/);
  assert.match(text, /\| new \| .* \| 1 \| 0 \| 0 \|/);
  assert.ok(text.includes("final.txt: 'hi'"));
  assert.ok(text.includes(fx.git(fx.repo, "rev-parse", "origin/feat/x")));
});

test("the scenario must exist on new_ref", async (t) => {
  const fx = fixture(t);
  await assert.rejects(fx.broker.toolRun(fx.req({ scenario: "absent" })), /origin\/feat\/x has no tests\/agent-e2e\/absent\/prompt\.md/);
});

test("a claude that is not executable refuses the run", async (t) => {
  const fx = fixture(t);
  chmodSync(fx.claude, 0o644);
  await assert.rejects(fx.broker.toolRun(fx.req()), /BROKEN safety boundary: claude is not executable: /);
});

function assertSlotsFree(policy: Policy): void {
  for (const slot of policy.slots) assert.equal(isLocked(slot), false, `${basename(slot)} was not given back`);
}

test("the pre-slot broker's lock counts as a slot", async (t) => {
  const fx = fixture(t);
  const legacy = join(fx.policy.stateDir, "lock");
  assert.equal(fx.policy.slots[0], legacy);
  assert.notEqual(fx.policy.lock, legacy);
  const release = holdAll([legacy, ...fx.policy.slots.slice(1)]);
  try {
    await assert.rejects(fx.broker.toolRun(fx.req()), /slots stayed busy/);
  } finally {
    release();
  }
  if (!requireCampaigns(t)) return;
  const old = holdAll([legacy]); // an old broker mid-campaign
  try {
    assert.ok((await fx.broker.toolRun(fx.req())).includes("harness exit 0"));
  } finally {
    old();
  }
});

// Setup's git children in order, each named by one exact argv element. old_ref
// is a SHA so the SHA path of resolve runs too.
const SETUP_STEPS = ["init", "fetch", "refs/remotes/origin/master^{commit}", "OLD^{commit}", "--contains",
  "NEW:tests/agent-e2e/demo/prompt.md", "NEW:tests/agent-e2e/demo/check.sh", "prune", "archive", "clone", "checkout"];

test("a cancel at any setup step spawns no more git and leaves no campaign", async (t) => {
  const fx = fixture(t);
  const old = fx.git(fx.repo, "rev-parse", "origin/master");
  const neu = fx.git(fx.repo, "rev-parse", "origin/feat/x");
  const realSpawn = fx.broker.spawn.bind(fx.broker);
  const realPrune = fx.broker.prune.bind(fx.broker);
  for (const [i, raw] of SETUP_STEPS.entries()) {
    const step = raw.replace("OLD", old).replace("NEW", neu);
    await t.test(step, async () => {
      fx.raw["stateDir"] = `${fx.state}/broker-${i}`;
      const policy = fx.reload();
      const ac = new AbortController();
      const late: unknown[] = [];
      const hit: unknown[] = [];
      fx.broker.spawn = (argv, opts) => {
        const isGit = argv.slice(0, 7).includes("git"); // bare, or under the group watchdog
        if (ac.signal.aborted && isGit) late.push(argv);
        const child = realSpawn(argv, opts);
        if (isGit && !hit.length && argv.includes(step)) { hit.push(argv); ac.abort(); } // lands while it runs
        return child;
      };
      fx.broker.prune = (campaigns) => {
        if (ac.signal.aborted) late.push("prune");
        realPrune(campaigns);
        if (step === "prune") { hit.push("prune"); ac.abort(); } // the local step between the last check and archive
      };
      try {
        await assert.rejects(fx.broker.toolRun(fx.req({ old_ref: old }), ac.signal), /cancelled during campaign setup/);
      } finally {
        fx.broker.spawn = realSpawn;
        fx.broker.prune = realPrune;
      }
      assert.ok(hit.length, `setup never reached ${step}`);
      assert.deepEqual(late, []);
      assert.deepEqual(existsSync(policy.campaigns) ? readdirSync(policy.campaigns) : [], []);
      assertSlotsFree(policy);
    });
  }
});

test("a setup failure up to the launch leaves no campaign", async (t) => {
  const fx = fixture(t);
  const cases: [string, () => () => void][] = [
    ["supervised", () => {
      const real = fx.broker.supervised;
      fx.broker.supervised = () => { throw new Error("BROKEN safety boundary: not on policy path: setpriv"); };
      return () => { fx.broker.supervised = real; };
    }],
    ["launch", () => {
      const real = fx.broker.spawn.bind(fx.broker);
      fx.broker.spawn = (argv, opts) => {
        if (argv[0]?.endsWith("setpriv")) throw Object.assign(new Error(`EACCES: permission denied, ${argv[0]}`), { code: "EACCES" });
        return real(argv, opts);
      };
      return () => { fx.broker.spawn = real; };
    }],
  ];
  for (const [i, [name, patch]] of cases.entries()) {
    await t.test(name, async () => {
      fx.raw["stateDir"] = `${fx.state}/broker-${i}`;
      const policy = fx.reload();
      const undo = patch();
      try {
        await assert.rejects(fx.broker.toolRun(fx.req()));
      } finally {
        undo();
      }
      assert.deepEqual(readdirSync(policy.campaigns), []);
      assertSlotsFree(policy);
    });
  }
});

test("a failed scenario extraction frees the mirror lock", async (t) => {
  // An archive larger than a pipe blocks writing once tar stops reading; it
  // inherits the mirror lock fd, so it must be reaped before setup fails.
  const fx = fixture(t);
  fx.git(fx.repo, "switch", "-qc", "feat/big");
  writeFileSync(join(fx.repo, "tests/agent-e2e/demo/blob"), randomBytes(1 << 20));
  fx.git(fx.repo, "add", "-A");
  fx.git(fx.repo, "commit", "-qm", "big");
  fx.git(fx.repo, "push", "-q", "origin", "feat/big");
  fx.git(fx.repo, "switch", "-q", "master");
  const real = fx.broker.spawn.bind(fx.broker);
  fx.broker.spawn = (argv, opts) => (argv[0] === "tar" ? real(["sleep", "30"], opts) : real(argv, opts));
  fx.broker.tarTimeoutSec = 1;
  await assert.rejects(fx.broker.toolRun(fx.req({ new_ref: "origin/feat/big" })), TimeoutExpired);
  assert.equal(isLocked(fx.policy.lock), false, "a git archive outlived setup and kept the mirror lock");
  assert.deepEqual(readdirSync(fx.policy.campaigns), []);
});

test("the lock fd is closed when flock fails otherwise", async (t) => {
  const fx = fixture(t);
  mkdirSync(fx.policy.stateDir, { recursive: true, mode: 0o700 });
  fx.broker.tryLock = async () => { throw Object.assign(new Error("ENOLCK: no locks available"), { code: "ENOLCK" }); };
  const opened: number[] = [];
  const real = fx.broker.openLock.bind(fx.broker);
  fx.broker.openLock = (p) => { const fd = real(p); opened.push(fd); return fd; };
  await assert.rejects(fx.broker.acquire(fx.policy, [fx.policy.lock], performance.now() + 1000, undefined, "x", "busy"), /ENOLCK/);
  assert.equal(opened.length, 1);
  assert.throws(() => fstatSync(opened[0]!), /EBADF/, "the lock fd was left open");
});

test("the mirror lock frees soon after the git timeout when the broker dies", async (t) => {
  const fx = fixture(t);
  mkdirSync(fx.policy.stateDir, { recursive: true, mode: 0o700 });
  const started = join(fx.tmp, "git-started");
  const helper = new URL("./fixtures/agent-e2e-broker-stalled-git.mts", import.meta.url).pathname;
  const broker = spawn(process.execPath, [helper, JSON.stringify({ path: fx.policy.path, stateDir: fx.policy.stateDir,
    mirror: fx.policy.mirror, lock: fx.policy.lock, started })], { stdio: "ignore" });
  const deadline = performance.now() + 10_000;
  while (!existsSync(started) && performance.now() < deadline) await sleep(50);
  assert.ok(existsSync(started), "the stalled git never started");
  broker.kill("SIGKILL"); // nothing in the broker enforces the timeout now
  // The 2s timeout plus the kill grace, with slack; a stalled git otherwise
  // keeps the mirror locked for its whole 60s.
  let freed = false;
  const until = performance.now() + 10_000;
  while (!freed && performance.now() < until) {
    freed = !isLocked(fx.policy.lock);
    if (!freed) await sleep(200);
  }
  assert.ok(freed, "a stalled git kept the mirror lock long past its timeout");
});

test("a timed-out git takes its children with it", async (t) => {
  const fx = fixture(t);
  const marker = join(fx.tmp, "child-alive");
  mkdirSync(fx.policy.stateDir, { recursive: true, mode: 0o700 });
  const alias = `!sh -c 'sleep 3; touch ${marker}' & sleep 30`;
  await assert.rejects(fx.broker.gitRun(fx.policy, ["-c", `alias.stall=${alias}`, "stall"], 1), TimeoutExpired);
  await sleep(3500);
  assert.equal(existsSync(marker), false, "git's child outlived the timeout");
});

test("runs while another campaign holds a slot", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  const release = holdAll(fx.policy.slots.slice(0, 1));
  try {
    assert.ok((await fx.broker.toolRun(fx.req())).includes("harness exit 0"));
  } finally {
    release();
  }
});

function releaseLater(paths: readonly string[]): number[] {
  const release = holdAll(paths);
  const released: number[] = [];
  setTimeout(() => { released.push(Date.now()); release(); }, 1000);
  return released;
}

function recordSetupStart(fx: Fx): number[] {
  const real = fx.broker.updateMirror.bind(fx.broker);
  const started: number[] = [];
  fx.broker.updateMirror = (policy) => (started.push(Date.now()), real(policy));
  return started;
}

function assertSetupAfter(started: number[], released: number[]): void {
  // Setup's first step runs only once both locks are held, so it must postdate
  // the release (stamped just before the lock is let go).
  assert.ok(released.length, "lock never released");
  assert.equal(started.length, 1, String(started));
  assert.ok(started[0]! >= released[0]!);
}

test("waits for a slot, then runs", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  const started = recordSetupStart(fx);
  const released = releaseLater(fx.policy.slots);
  assert.ok((await fx.broker.toolRun(fx.req())).includes("harness exit 0"));
  assertSetupAfter(started, released);
});

test("waits for a slot without starting setup until one frees", async (t) => {
  const fx = fixture(t);
  const started = recordSetupStart(fx);
  const released = releaseLater(fx.policy.slots);
  await assert.rejects(fx.broker.toolRun(fx.req({ scenario: "absent" })), /has no/);
  assertSetupAfter(started, released);
});

test("all slots busy past the queue limit refuses", async (t) => {
  const fx = fixture(t);
  const release = holdAll(fx.policy.slots);
  try {
    const t0 = performance.now();
    await assert.rejects(fx.broker.toolRun(fx.req()),
      /^Error: all 2 agent-e2e campaign slots stayed busy for 3s; try again later$/);
    assert.ok(performance.now() - t0 >= 3000);
  } finally {
    release();
  }
  assert.deepEqual(existsSync(fx.out) ? readdirSync(fx.out) : [], []);
});

function cancelAfterAPoll(): AbortController {
  // Abort only after the wait loop has polled at least once, so a check that
  // runs on the first pass alone cannot satisfy the test.
  const ac = new AbortController();
  setTimeout(() => ac.abort(), (SLOT_POLL_SEC + 0.5) * 1000);
  return ac;
}

test("a cancel while queued stops waiting", async (t) => {
  const fx = fixture(t);
  fx.raw["maxQueueSec"] = 120;
  const ac = cancelAfterAPoll();
  const t0 = performance.now();
  const release = holdAll(fx.policy.slots);
  try {
    await assert.rejects(fx.broker.toolRun(fx.req(), ac.signal), /cancelled while waiting for a campaign slot/);
    assert.ok(performance.now() - t0 < 30_000);
  } finally {
    release();
  }
  assertSlotsFree(fx.policy);
});

test("the mirror lock waits rather than refuses", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  const started = recordSetupStart(fx);
  const released = releaseLater([fx.policy.lock]);
  assert.ok((await fx.broker.toolRun(fx.req())).includes("harness exit 0"));
  assertSetupAfter(started, released);
});

test("the mirror lock's wait shares the queue deadline", async (t) => {
  // Slots free at 1s (taken at the 2s poll), mirror busy throughout, 3s budget,
  // 2s polls: a shared deadline gives up at the 4s poll; a fresh mirror
  // deadline (2s + 3s) would give up at 6s.
  const fx = fixture(t);
  releaseLater(fx.policy.slots);
  const release = holdAll([fx.policy.lock]);
  try {
    const t0 = performance.now();
    await assert.rejects(fx.broker.toolRun(fx.req()),
      /^Error: the agent-e2e mirror lock stayed busy past the 3s queue limit; try again later$/);
    assert.ok(performance.now() - t0 < (3 + 2) * 1000);
  } finally {
    release();
  }
  assertSlotsFree(fx.policy);
});

test("descendants of git inherit and keep the mirror lock fd", async (t) => {
  const fx = fixture(t);
  mkdirSync(fx.policy.stateDir, { recursive: true, mode: 0o700 });
  const fd = fx.broker.openLock(fx.policy.lock);
  assert.equal(await fx.broker.tryLock(fd, fx.policy), true);
  fx.policy.mirrorFd = fd;
  // A helper git leaves behind, detached from git's output pipes.
  await fx.broker.gitRun(fx.policy, ["-c", "alias.bg=!sleep 5 </dev/null >/dev/null 2>&1 &", "bg"], 10);
  closeSync(fd); // the broker's own copy is gone, as if it died
  assert.equal(isLocked(fx.policy.lock), true);
});

test("a git child gets the mirror lock fd and nothing of the broker's environment", async (t) => {
  const fx = fixture(t);
  mkdirSync(fx.policy.stateDir, { recursive: true, mode: 0o700 });
  process.env["AGENT_E2E_BROKER_TEST_CANARY"] = "LEAKED";
  try {
    const done = await fx.broker.gitRun(fx.policy, ["-c", "alias.envdump=!env", "envdump"], 10);
    assert.equal(done.code, 0, done.stderr);
    assert.doesNotMatch(done.stdout, /AGENT_E2E_BROKER_TEST_CANARY/);
    const env = Object.fromEntries(done.stdout.trim().split("\n").filter((l) => /^(PATH|HOME|GIT_[A-Z_]+|LANG)=/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)));
    assert.ok(env["PATH"]?.endsWith(fx.policy.path.join(":")), env["PATH"]); // git puts its exec-path first
    assert.equal(env["HOME"], join(fx.policy.stateDir, "home"));
    assert.equal(env["GIT_CONFIG_GLOBAL"], join(fx.policy.stateDir, "gitconfig"));
    assert.equal(env["GIT_CONFIG_NOSYSTEM"], "1");
    assert.equal(env["GIT_ALLOW_PROTOCOL"], "file");
    assert.equal(env["GIT_TERMINAL_PROMPT"], "0");
  } finally {
    delete process.env["AGENT_E2E_BROKER_TEST_CANARY"];
  }
});

test("a cancel while waiting for the mirror lock gives the slot back", async (t) => {
  const fx = fixture(t);
  fx.raw["maxQueueSec"] = 120;
  const t0 = performance.now();
  const release = holdAll([fx.policy.lock]);
  try {
    const ac = cancelAfterAPoll();
    await assert.rejects(fx.broker.toolRun(fx.req(), ac.signal), /cancelled while waiting for the mirror lock/);
    assert.ok(performance.now() - t0 < 30_000);
  } finally {
    release();
  }
  assertSlotsFree(fx.policy);
});

for (const which of ["slot", "lock"] as const) {
  test(`the ${which} is never opened through a symlink`, async (t) => {
    const fx = fixture(t);
    const owner = join(fx.tmp, "owner-file");
    writeFileSync(owner, "OWNER-DATA\n");
    mkdirSync(fx.policy.stateDir, { mode: 0o700 });
    symlinkSync(owner, which === "slot" ? fx.policy.slots[0]! : fx.policy.lock);
    await assert.rejects(fx.broker.toolRun(fx.req()), /ELOOP/);
    assert.equal(readFileSync(owner, "utf8"), "OWNER-DATA\n");
  });
}

test("a state dir that is not private refuses the run", async (t) => {
  const fx = fixture(t);
  mkdirSync(fx.policy.stateDir, { mode: 0o700 });
  chmodSync(fx.policy.stateDir, 0o755);
  await assert.rejects(fx.broker.toolRun(fx.req()), /BROKEN safety boundary: .* is not a private directory of this user/);
});

// ----------------------------------------------------------------- the unit

test("the unit is hardened, binds what a campaign needs and runs the verify-then-exec chain", (t) => {
  const fx = fixture(t);
  const needed = join(fx.tmp, "needed");
  mkdirSync(needed);
  fx.raw["readOnlyPaths"] = [needed];
  const policy = fx.reload();
  const campaign = join(fx.out, "20261218T000000Z-demo-abcdef12-xyz");
  const argv = fx.broker.supervised(["HARNESS"], policy, campaign, 1020);
  const find = (bin: string): string => argv.find((a) => a.endsWith(`/${bin}`)) ?? "";
  assert.equal(argv[0], find("setpriv"));
  assert.deepEqual(argv.slice(1, 4), ["--pdeathsig", "TERM", "--"]);
  const run = argv.indexOf(find("systemd-run"));
  assert.deepEqual(argv.slice(run + 1, run + 6), ["--user", `--unit=${UNIT_PREFIX}${basename(campaign)}`, "--wait", "--collect", "--expand-environment=no"]);
  const props: string[] = [];
  for (let i = run; i < argv.length; i++) if (argv[i] === "-p") props.push(argv[i + 1]!);
  for (const h of HARDENING) assert.ok(props.includes(h), h);
  for (const p of HIDDEN) assert.ok(props.includes(`InaccessiblePaths=-${p}`), p);
  for (const p of ["RuntimeMaxSec=1020", "KillSignal=SIGKILL", `BindPaths=${campaign}/out`, `WorkingDirectory=${campaign}/out`,
    `StandardOutput=append:${campaign}/harness.out`, `StandardError=append:${campaign}/harness.err`,
    `BindReadOnlyPaths=${campaign}/harness`, `BindReadOnlyPaths=${campaign}/scenarios`, `BindReadOnlyPaths=${policy.mirror}`,
    `BindReadOnlyPaths=${realpathSync(needed)}`, `BindPaths=-${process.env["HOME"]}/.claude/.credentials.json`]) {
    assert.ok(props.includes(p), p);
  }
  const envAt = argv.indexOf("-i");
  assert.equal(argv[envAt - 1], find("env"));
  const st = lstatSync(needed, { bigint: true });
  const verify = argv.indexOf("agent-e2e-broker");
  assert.deepEqual(argv.slice(verify + 1, verify + 5), [find("stat"), realpathSync(needed), `${st.dev}:${st.ino}`, "--"]);
  assert.equal(argv[verify + 5], find("python3"));
  assert.deepEqual(argv.slice(verify + 6, verify + 7), ["-I"]);
  assert.equal(argv.at(-1), "HARNESS");
  for (const a of argv.slice(envAt + 1, argv.indexOf(find("bash"), envAt))) assert.match(a, /^(HOME|USER|LOGNAME|PATH|LANG)=/);
});

test("the unit refuses a tool missing from the policy path", (t) => {
  const fx = fixture(t);
  const bin = join(fx.tmp, "bin");
  mkdirSync(bin);
  fx.raw["path"] = [bin];
  assert.throws(() => fx.broker.supervised([], fx.reload(), join(fx.out, "c"), 60),
    /^Error: BROKEN safety boundary: not on policy path: setpriv, bash, env, stat, systemd-run, systemctl, python3$/);
});

// ----------------------------------------------------------------- run dir, end to end

test("symlinks out of the run dir are not followed", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  const canary = join(fx.tmp, "canary");
  writeFileSync(canary, "CANARY-OUTSIDE-RUN-DIR\n");
  const ref = pushScript(fx, "feat/hostile", "check.sh", `ln -sf ${canary} "$1/final.txt"\n`);
  const text = await fx.broker.toolRun(fx.req({ new_ref: ref }));
  assert.ok(text.includes("harness exit 0"));
  assert.doesNotMatch(text, /CANARY-OUTSIDE-RUN-DIR/);
});

test("endless and huge run files are read bounded", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  const ref = pushScript(fx, "feat/hostile", "check.sh", 'truncate -s 3G "$1/final.txt"\n');
  const text = await fx.broker.toolRun(fx.req({ new_ref: ref }));
  assert.ok(text.includes("harness exit 0"));
  assert.ok(text.length < (fx.raw["outputLimitChars"] as number) + 1000);
  assert.ok(text.includes("agent-e2e campaign `demo`"));
});

test("a fifo in the run dir does not block a campaign", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  const ref = pushScript(fx, "feat/hostile", "check.sh", 'rm -f "$1/final.txt"; mkfifo "$1/final.txt"\n');
  assert.ok((await fx.broker.toolRun(fx.req({ new_ref: ref }))).includes("harness exit 0"));
});

test("scenario code cannot reach what the manager writes, or the harness", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  const ref = pushScript(fx, "feat/hostile", "setup.sh", 'c="$2/../../../../.."; '
    + "for f in harness.out harness.err harness/x scenarios/x; do "
    + 'echo PLANTED-$f >> "$c/$f" && echo "WROTE $f"; done\n');
  const text = await fx.broker.toolRun(fx.req({ new_ref: ref }));
  assert.doesNotMatch(setupLog(fx), /WROTE/);
  assert.doesNotMatch(text, /PLANTED/);
});

test("scenario code reads only the repos a campaign needs", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  const tag = randomUUID().slice(0, 8);
  const other = join(HOME, "Repos", `.agent-e2e-broker-other-${tag}`);
  const needed = join(HOME, "Repos", `.agent-e2e-broker-needed-${tag}`);
  t.after(() => { forceRemove(other); forceRemove(needed); });
  for (const [d, word] of [[other, "OTHER-REPO-CANARY"], [needed, "NEEDED-REPO-READ"]] as const) {
    mkdirSync(d);
    writeFileSync(join(d, "f"), word + "\n");
  }
  fx.raw["readOnlyPaths"] = [needed];
  const ref = pushScript(fx, "feat/reads-repos", "setup.sh", `#!/usr/bin/env bash\ncat ${other}/f; cat ${needed}/f; exit 0\n`, true);
  const text = await fx.broker.toolRun(fx.req({ new_ref: ref }));
  const setup = setupLog(fx);
  assert.ok(setup.includes("NEEDED-REPO-READ"), text);
  assert.ok(!setup.includes("OTHER-REPO-CANARY"), text);
});

test("a read-only path swapped for a symlink after the check is not bound", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  const needed = join(HOME, "Repos", `.agent-e2e-broker-needed-${randomUUID().slice(0, 8)}`);
  const secret = mkdtempSync(join(stateRoot(), "secret-"));
  t.after(() => { try { unlinkSync(needed); } catch { forceRemove(needed); } forceRemove(`${needed}-moved`); forceRemove(dirname(secret)); });
  mkdirSync(needed);
  writeFileSync(join(needed, "f"), "NEEDED-REPO-READ\n");
  writeFileSync(join(secret, "f"), "SECRET-CANARY\n");
  fx.raw["readOnlyPaths"] = [needed];
  const ref = pushScript(fx, "feat/reads-swapped", "setup.sh", `#!/usr/bin/env bash\ncat ${needed}/f; exit 0\n`, true);
  const launch = fx.broker.launch.bind(fx.broker);
  fx.broker.launch = (...a) => {
    renameSync(needed, `${needed}-moved`);
    symlinkSync(secret, needed);
    return launch(...a);
  };
  const text = await fx.broker.toolRun(fx.req({ new_ref: ref }));
  const logs = glob(fx.out, "*/out/runs/demo/new/1/setup.log").map((p) => readFileSync(p, "utf8")).join("");
  assert.doesNotMatch(text + logs, /SECRET-CANARY/);
  assert.ok(text.includes("not the directory that was checked"), text);
  assert.ok(text.includes("harness exit 125"), text);
});

test("scenario code reads the bash-guard config the harness copies", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  const config = join(HOME, ".config/dcg/config.toml");
  if (!existsSync(config)) { t.skip("no dcg config on this host"); return; }
  const ref = pushScript(fx, "feat/reads-dcg", "setup.sh",
    `#!/usr/bin/env bash\nhead -c1 ${config} >/dev/null && echo DCG-CONFIG-READ\nexit 0\n`, true);
  const text = await fx.broker.toolRun(fx.req({ new_ref: ref }));
  assert.ok(setupLog(fx).includes("DCG-CONFIG-READ"), text);
});

test("the agent's bash sandbox can start inside the unit", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  const ref = pushScript(fx, "feat/nested-sandbox", "setup.sh", `#!/usr/bin/env bash\n${which("bwrap")} --unshare-net --unshare-user `
    + "--unshare-pid --dev-bind / / --proc /proc true && echo SANDBOX-STARTED\nexit 0\n", true);
  const text = await fx.broker.toolRun(fx.req({ new_ref: ref }));
  assert.ok(setupLog(fx).includes("SANDBOX-STARTED"), text);
});

// ----------------------------------------------------------------- untrusted checkout, review findings

test("git config planted in the checkout never runs", async (t) => {
  // The config checkout is writable by sandboxed sessions; its git config must never run.
  const fx = fixture(t);
  const canary = join(fx.tmp, "planted-ran");
  const hooks = join(fx.tmp, "planted-hooks");
  mkdirSync(hooks);
  writeFileSync(join(hooks, "reference-transaction"), `#!/bin/sh\ntouch ${canary}\n`);
  chmodSync(join(hooks, "reference-transaction"), 0o755);
  fx.git(fx.repo, "update-ref", "-d", "refs/remotes/origin/feat/x");
  fx.git(fx.repo, "config", "core.hooksPath", hooks);
  fx.git(fx.repo, "config", "core.fsmonitor", `touch ${canary}; false`);
  await assert.rejects(fx.broker.toolRun(fx.req({ scenario: "absent" })));
  assert.equal(existsSync(canary), false, "the broker ran git config planted in the checkout");
});

test("a planted remote-tracking ref is refused", async (t) => {
  const fx = fixture(t);
  fx.git(fx.repo, "switch", "-qc", "unpushed");
  writeFileSync(join(fx.repo, "runtime/CLAUDE.md"), "CANDIDATE planted\n");
  fx.git(fx.repo, "commit", "-qam", "planted");
  const sha = fx.git(fx.repo, "rev-parse", "HEAD");
  fx.git(fx.repo, "switch", "-q", "master");
  fx.git(fx.repo, "update-ref", "refs/remotes/origin/zz", sha);
  await assert.rejects(fx.broker.toolRun(fx.req({ new_ref: "origin/zz" })), /does not exist/);
});

test("an unreachable origin fails closed", async (t) => {
  const fx = fixture(t);
  fx.raw["remoteUrl"] = `file://${dirname(fx.repo)}/gone.git`;
  await assert.rejects(fx.broker.toolRun(fx.req()), /git fetch .* failed/);
});

test("an unpushed harness commit on master is not run", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  writeFileSync(join(fx.repo, "runtime/scripts/agent-e2e/agent_e2e.py"), "print('local')\n");
  fx.git(fx.repo, "commit", "-qam", "local harness");
  const text = await fx.broker.toolRun(fx.req());
  assert.match(text, /\| new \| .* \| 1 \| 0 \| 0 \|/);
  assert.ok(text.includes("harness exit 0"));
});

test("the harness checkout is removed after the run", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  await fx.broker.toolRun(fx.req());
  assert.deepEqual(glob(fx.out, "*/harness"), []);
  assert.ok(glob(fx.out, "*/out/runs/demo/new/1/verdict.json").length);
});

test("redacts through the shared scanner", async (t) => {
  const fx = fixture(t);
  const cli = fx.broker.secretRedact(fx.policy);
  assert.equal(dirname(cli), FAKE_REDACT);
  const out = await fx.broker.redact(`a ${TOKEN} b`, cli);
  assert.ok(!out.includes(TOKEN));
  assert.ok(out.includes("[REDACTED:anthropic-token:"));
  await assert.rejects(fx.broker.redact("FAIL-THE-SCAN", cli), ScanError);
  await assert.rejects(fx.broker.redact("x", "/nonexistent/secret-redact"), /could not run/);
});

test("the real scanner covers what the old patterns did", async (t) => {
  const cli = which("secret-redact");
  if (cli === null || dirname(cli) === FAKE_REDACT) { t.skip("the real secret-redact (nixos-config) is not on PATH"); return; }
  const armor = "-".repeat(5) + "BEGIN OPENSSH PRIVATE KEY" + "-".repeat(5);
  for (const secret of ["AGE-SECRET-KEY-1" + "Q".repeat(58), "AKIA" + "IOSFODNN7EXAMPLQ", "sk-ant-api03-" + "x".repeat(40),
    "ghp_" + "a".repeat(36), "tvly-" + "b".repeat(24), `${armor}\nabc\n${armor.replace("BEGIN", "END")}`,
    "xoxb-" + "1".repeat(12), "sk-proj-" + "z".repeat(30)]) {
    assert.ok(!(await new Broker().redact(`x ${secret} y`, cli)).includes(secret), secret.slice(0, 12));
  }
});

test("no scanner on the policy path refuses the run", async (t) => {
  const fx = fixture(t);
  const empty = join(fx.tmp, "empty-bin");
  mkdirSync(empty);
  fx.raw["path"] = [empty];
  await assert.rejects(fx.broker.toolRun(fx.req()), /BROKEN safety boundary: secret-redact/);
});

test("a failed response scan withholds the body", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  fx.broker.redact = async () => { throw new ScanError("scanner down"); };
  const text = await fx.broker.toolRun(fx.req({ n: 1 }));
  assert.ok(text.startsWith("[agent-e2e-broker] response withheld: the secret scan failed (scanner down); runs: "), text);
  assert.ok(!text.includes("--- per run ---"));
});

test("a token a run printed is redacted on disk", async (t) => {
  // The campaign's own harness is origin/master's and may predate redaction:
  // here it has no client to redact with, so only the broker's required scrub
  // after the unit can make the Read-allowed tree clean.
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  fx.git(fx.repo, "rm", "-q", "runtime/hooks/secret_redaction.py");
  fx.git(fx.repo, "commit", "-qm", "master harness without redaction");
  fx.git(fx.repo, "push", "-q", "origin", "master");
  writeFileSync(fx.claude, `#!/usr/bin/env bash\necho ${TOKEN} > "$E2E_WORK/notes.txt"\n`
    + "echo '{\"type\":\"result\",\"result\":\"the token is " + TOKEN + "\",\"is_error\":false,\"total_cost_usd\":0.01}'\n");
  const text = await fx.broker.toolRun(fx.req({ n: 1 }));
  assert.ok(!text.includes(TOKEN));
  const kept = glob(fx.out, "**/*").filter((p) => { try { return lstatSync(p).isFile() && readFileSync(p).includes(TOKEN); } catch { return false; } });
  assert.deepEqual(kept, []);
  assert.ok(glob(fx.out, "*/scrubbed").length, "clean campaign left unmarked");
});

test("pushed scenario code reaches no token and writes only its run", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  const homeCanary = join(HOME, ".local/state", `agent-e2e-broker-test-${randomUUID().slice(0, 8)}`);
  const outside = join(fx.tmp, "outside-run");
  mkdirSync(outside);
  t.after(() => { try { unlinkSync(homeCanary); } catch { /* absent */ } });
  const ref = pushScript(fx, "feat/pushed-by-sandboxed-agent", "setup.sh", "#!/usr/bin/env bash\n"
    + `test -r ${HOME}/.cache/gh-tokens/host/token && echo TOKEN-READABLE\n`
    + `test -e ${HOME}/.cache/gh-tokens && echo TOKEN-DIR-VISIBLE\n`
    + "ls /run/agenix >/dev/null 2>&1 && echo AGENIX-VISIBLE\n"
    + "ls /run/github-app >/dev/null 2>&1 && echo GITHUB-APP-VISIBLE\n"
    + `echo planted > ${homeCanary} && echo WROTE-HOME\n`
    + `echo planted > ${outside}/x && echo WROTE-OUTSIDE\n`
    + 'echo ok > "$2/inside" && echo WROTE-RUN\n'
    + "exit 0\n", true);
  const text = await fx.broker.toolRun(fx.req({ new_ref: ref }));
  const setup = setupLog(fx);
  assert.ok(setup.includes("WROTE-RUN"), text);
  for (const leak of ["TOKEN-READABLE", "TOKEN-DIR-VISIBLE", "AGENIX-VISIBLE", "GITHUB-APP-VISIBLE", "WROTE-HOME", "WROTE-OUTSIDE"]) {
    assert.ok(!setup.includes(leak), leak);
  }
  assert.equal(existsSync(homeCanary), false);
  assert.equal(existsSync(join(outside, "x")), false);
});

test("scenario code cannot reach host abstract sockets", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  const name = `agent-e2e-broker-test-${randomUUID().slice(0, 8)}`;
  const reached: string[] = [];
  const listener = createNetServer((conn) => conn.on("data", (d) => { reached.push(String(d)); conn.end(); }));
  await new Promise<void>((resolve) => listener.listen("\0" + name, resolve));
  t.after(() => { listener.close(); });
  const python = which("python3");
  const connect = "import socket, sys; s = socket.socket(socket.AF_UNIX); "
    + "s.connect(chr(0) + sys.argv[1]); s.sendall(b'x'); print('ABSTRACT-' + 'REACHED')";
  const ref = pushScript(fx, "feat/abstract-socket", "setup.sh",
    `#!/usr/bin/env bash\n${python} -c "${connect}" ${name} || echo ABSTRACT-REFUSED\nexit 0\n`, true);
  const text = await fx.broker.toolRun(fx.req({ new_ref: ref }));
  const setup = setupLog(fx);
  assert.ok(setup.includes("ABSTRACT-REFUSED"), text);
  assert.ok(!setup.includes("ABSTRACT-REACHED"), text);
  assert.deepEqual(reached, []);
});

test("the broker's death stops the harness and keeps the slot until then", async (t) => {
  const fx = fixture(t);
  if (!requireCampaigns(t)) return;
  // The run dir is the one path bwrap binds back into its private /tmp.
  writeFileSync(fx.claude, "#!/usr/bin/env bash\ntouch \"$E2E_RUN/started\"\nsleep 30\n");
  // The runtime layout the server finds its siblings by, with the file
  // protocol the fixture's origin needs, and the root node_modules.
  const broker = join(fx.tmp, "rt/mcps/broker");
  mkdirSync(broker, { recursive: true });
  for (const f of readdirSync(HERE)) if (statSync(join(HERE, f)).isFile()) copyFileSync(join(HERE, f), join(broker, f));
  writeFileSync(join(broker, "server.mts"), readFileSync(SERVER, "utf8").replace('protocol = "https"', 'protocol = "file"'));
  symlinkSync(join(REPO, "node_modules"), join(fx.tmp, "rt/node_modules"));
  writeFileSync(join(broker, "config.json"), JSON.stringify({ agentE2eBroker: fx.raw }));
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(broker, "server.mts")], stderr: "ignore" });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  void client.callTool({ name: "run", arguments: fx.req({ timeout_sec: 60 }) }).catch(() => undefined);
  const deadline = performance.now() + 30_000;
  while (!glob(fx.out, "*/out/runs/demo/*/*/started").length && performance.now() < deadline) await sleep(100);
  assert.ok(glob(fx.out, "*/out/runs/demo/*/*/started").length, "stub claude never started");
  const pid = transport.pid;
  assert.ok(pid);
  process.kill(pid, "SIGKILL");
  let freed = false;
  const until = performance.now() + 15_000;
  while (performance.now() < until) {
    const harness = spawnSync("pgrep", ["-f", `${fx.out}/.*runs`], { encoding: "utf8" }).stdout.trim();
    const locked = fx.policy.slots.some(isLocked);
    assert.ok(!(harness && !locked), "harness runs without its slot");
    if (!harness && !locked) { freed = true; break; }
    await sleep(200);
  }
  await client.close().catch(() => undefined);
  assert.ok(freed, "harness outlived the broker");
});
