// node --test tests/ts/agent-e2e-broker-unit.test.mts
//
// agent-e2e-broker campaigns in a real hardened user unit, with the real harness
// and a stub claude. Skipped unless the user manager can start a unit hardened
// like a campaign's and bubblewrap can build the harness's sandbox (a CI runner
// or a sandboxed session can do neither). Fixtures sit under the real ~/worktrees
// and ~/.local/state: the unit hides /home and has a private /tmp.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as listen } from "node:net";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { HARDENING, HIDDEN } from "../../runtime/mcps/agent-e2e-broker/unit.mts";
import { connectWith, textOf } from "./_lib/mcp.mts";

const ROOT = join(import.meta.dirname, "../..");
const SERVER = join(ROOT, "runtime/mcps/agent-e2e-broker/server.mts");
const SERVE = join(import.meta.dirname, "_lib/serve.mts");
const HOME = userInfo().homedir;
const FAKE_REDACT = join(ROOT, "tests/stubs/secret-redact-fake");
const LONG = { timeout: 600_000 };

function unavailable(): string | undefined {
  const props = [...HARDENING, ...HIDDEN.map((p) => `InaccessiblePaths=-${p}`), `BindReadOnlyPaths=${HOME}`].flatMap((p) => ["-p", p]);
  const unit = spawnSync("systemd-run", ["--user", "--wait", "--collect", "--quiet", ...props, "true"], { encoding: "utf8", timeout: 60_000 });
  if (unit.status !== 0) return `the user manager cannot start a hardened unit here: ${unit.stderr.trim().split("\n").at(-1)}`;
  const bwrap = spawnSync("bwrap", ["--dev-bind", "/", "/", "--ro-bind", HOME, HOME, "--tmpfs", "/tmp", "true"], { encoding: "utf8" });
  if (bwrap.status !== 0) return `bubblewrap cannot build the harness's sandbox here: ${bwrap.stderr.trim()}`;
  return undefined;
}
const skip = unavailable();

for (const d of ["Repos", "worktrees", ".local/state"]) mkdirSync(join(HOME, d), { recursive: true });
const made: string[] = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const scratch = (parent: string, prefix: string): string => {
  const d = mkdtempSync(join(HOME, parent, prefix));
  made.push(d);
  return d;
};

interface World { root: string; repo: string; state: string; bin: string; deps: object; push: (branch: string, files: Record<string, string>) => string }

/** An origin with master and feat/x, a stub claude, and broker state, as tests/ts/agent-e2e-broker.test.mts has, on the real home. */
function world(raw: Record<string, unknown> = {}, claude = "echo '{\"type\":\"result\",\"result\":\"hi\",\"is_error\":false,\"total_cost_usd\":0.01}'"): World {
  const root = scratch("worktrees", ".agent-e2e-broker-test-");
  writeFileSync(join(root, "gitconfig"), "[user]\n\tname=t\n\temail=t@t\n[init]\n\tdefaultBranch=master\n");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]): string => execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf8" }).trim();
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin], { env });
  const repo = join(root, "repo");
  execFileSync("git", ["clone", "-q", origin, repo], { env, stdio: "ignore" });
  for (const file of ["runtime/scripts/agent-e2e/agent_e2e.py", "runtime/hooks/secret_redaction.py"]) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    copyFileSync(join(ROOT, file), join(repo, file));
  }
  const scen = join(repo, "tests/agent-e2e/demo");
  mkdirSync(scen, { recursive: true });
  writeFileSync(join(scen, "prompt.md"), "say hi\n");
  writeFileSync(join(scen, "setup.sh"), "#!/usr/bin/env bash\n");
  writeFileSync(join(scen, "check.sh"), "#!/usr/bin/env bash\ngrep -q CANDIDATE \"$1/home/.claude/CLAUDE.md\" && { echo cand; exit 0; } || { echo base; exit 1; }\n");
  writeFileSync(join(repo, "runtime/CLAUDE.md"), "base\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("push", "-q", "origin", "master");
  git("switch", "-qc", "feat/x");
  writeFileSync(join(repo, "runtime/CLAUDE.md"), "CANDIDATE\n");
  git("commit", "-qam", "cand");
  git("push", "-q", "origin", "feat/x");
  git("switch", "-q", "master");
  const stub = join(root, "claude");
  writeFileSync(stub, `#!/usr/bin/env bash\n${claude}\n`, { mode: 0o755 });
  const state = join(scratch(".local/state", "agent-e2e-broker-test-"), "broker");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({ agentE2eBroker: {
    version: 1, remoteUrl: `file://${origin}`, stateDir: state, harness: "runtime/scripts/agent-e2e/agent_e2e.py",
    scenarioRoot: "tests/agent-e2e", claudeExecutable: stub, path: [bin, FAKE_REDACT, ...(process.env.PATH ?? "").split(":").filter(isAbsolute)],
    models: ["haiku"], maxSamples: 2, maxJobs: 2, maxBudgetUsd: 3, maxTimeoutSec: 900, maxCallSec: 3600, outputLimitChars: 20000,
    readOnlyPaths: [], maxCampaigns: 2, maxQueueSec: 3, ...raw,
  } }));
  /** Pushes BRANCH off master with FILES (paths under tests/agent-e2e/demo) prefixed to the existing ones; returns origin/BRANCH. */
  const push = (branch: string, files: Record<string, string>): string => {
    git("switch", "-qc", branch);
    for (const [name, body] of Object.entries(files)) writeFileSync(join(scen, name), `#!/usr/bin/env bash\n${body}\nexit 0\n`);
    git("commit", "-qam", branch);
    git("push", "-q", "origin", branch);
    git("switch", "-q", "master");
    return `origin/${branch}`;
  };
  return { root, repo, state, bin, push, deps: { config, home: HOME, user: userInfo().username, protocol: "file" } };
}

const req = (over: Record<string, unknown> = {}) => ({ scenario: "demo", old_ref: "origin/master", new_ref: "origin/feat/x", model: "haiku", ...over });
const setupLog = (w: World): string => {
  const campaigns = join(w.state, "campaigns");
  return readdirSync(campaigns).map((c) => join(campaigns, c, "out/runs/demo/new/1/setup.log")).filter(existsSync).map((p) => readFileSync(p, "utf8")).join("");
};

test("unit: old vs new from pushed refs, through the real harness", { skip }, async () => {
  const w = world();
  const client = await connectWith(SERVER, w.deps);
  try {
    const body = textOf(await client.callTool({ name: "run", arguments: req() }, LONG));
    assert.match(body, /--- harness exit 0 ---$/);
    assert.match(body, /\| old \| .* \| 0 \| 1 \| 0 \|/);
    assert.match(body, /\| new \| .* \| 1 \| 0 \| 0 \|/);
    assert.match(body, /final\.txt: "hi"/);
    const campaigns = readdirSync(join(w.state, "campaigns"));
    assert.equal(campaigns.length, 1);
    assert.ok(existsSync(join(w.state, "campaigns", campaigns[0]!, "scrubbed")));
    assert.equal(existsSync(join(w.state, "campaigns", campaigns[0]!, "harness")), false);
  } finally {
    await client.close();
  }
});

test("unit: scenario code reaches no token, no other repo, and writes only its run", { skip }, async () => {
  const other = scratch("Repos", ".agent-e2e-broker-other-");
  writeFileSync(join(other, "f"), "OTHER-REPO-CANARY\n");
  const needed = scratch("Repos", ".agent-e2e-broker-needed-");
  writeFileSync(join(needed, "f"), "NEEDED-REPO-READ\n");
  const w = world({ readOnlyPaths: [needed] });
  const canary = join(scratch(".local/state", "agent-e2e-broker-canary-"), "x");
  const ref = w.push("feat/hostile", { "setup.sh": [
    `cat ${other}/f; cat ${needed}/f`,
    `test -e ${HOME}/.cache/gh-tokens && echo TOKEN-DIR-VISIBLE`,
    "ls /run/agenix >/dev/null 2>&1 && echo AGENIX-VISIBLE",
    `echo planted > ${canary} && echo WROTE-HOME`,
    'c="$2/../../../../.."; for f in harness.out harness.err harness/x scenarios/x; do echo PLANTED >> "$c/$f" && echo "WROTE $f"; done',
    'echo ok > "$2/inside" && echo WROTE-RUN',
  ].join("\n") });
  const client = await connectWith(SERVER, w.deps);
  try {
    const body = textOf(await client.callTool({ name: "run", arguments: req({ new_ref: ref }) }, LONG));
    const log = setupLog(w);
    assert.match(log, /NEEDED-REPO-READ/, body);
    assert.match(log, /WROTE-RUN/, body);
    for (const leak of ["OTHER-REPO-CANARY", "TOKEN-DIR-VISIBLE", "AGENIX-VISIBLE", "WROTE-HOME", "WROTE harness", "WROTE scenarios"]) {
      assert.ok(!log.includes(leak), `${leak}\n${log}`);
    }
    assert.equal(existsSync(canary), false);
    assert.ok(!body.includes("PLANTED"));
  } finally {
    await client.close();
  }
});

test("unit: a read-only path swapped for a symlink after the check is not bound", { skip }, async () => {
  const needed = scratch("Repos", ".agent-e2e-broker-needed-");
  writeFileSync(join(needed, "f"), "NEEDED-REPO-READ\n");
  const secret = scratch(".local/state", "agent-e2e-broker-secret-");
  writeFileSync(join(secret, "f"), "SECRET-CANARY\n");
  const w = world({ readOnlyPaths: [needed] });
  // The swap lands between the broker's check and the unit's start: setpriv is the first program of the launch.
  const setpriv = execFileSync("sh", ["-c", "command -v setpriv"], { encoding: "utf8" }).trim();
  writeFileSync(join(w.bin, "setpriv"), `#!/bin/sh\nmv ${needed} ${needed}-moved && ln -s ${secret} ${needed}\nexec ${setpriv} "$@"\n`, { mode: 0o755 });
  made.push(`${needed}-moved`);
  const ref = w.push("feat/reads", { "setup.sh": `cat ${needed}/f` });
  const client = await connectWith(SERVER, w.deps);
  try {
    const body = textOf(await client.callTool({ name: "run", arguments: req({ new_ref: ref }) }, LONG));
    assert.ok(!(body + setupLog(w)).includes("SECRET-CANARY"), body);
    assert.match(body, /not the directory that was checked/);
    assert.match(body, /--- harness exit 125 ---$/);
  } finally {
    rmSync(needed, { force: true });
    await client.close();
  }
});

test("unit: scenario code cannot reach the host's abstract unix sockets", { skip }, async () => {
  const name = `agent-e2e-broker-test-${process.pid}`;
  const reached: string[] = [];
  const server = listen((s) => s.on("data", (d) => reached.push(String(d)))).listen(`\0${name}`);
  const w = world();
  const ref = w.push("feat/abstract", { "setup.sh":
    `python3 -c "import socket, sys; s = socket.socket(socket.AF_UNIX); s.connect(chr(0) + sys.argv[1]); s.sendall(b'x'); print('ABSTRACT-' + 'REACHED')" ${name} || echo ABSTRACT-REFUSED` });
  const client = await connectWith(SERVER, w.deps);
  try {
    const body = textOf(await client.callTool({ name: "run", arguments: req({ new_ref: ref }) }, LONG));
    const log = setupLog(w);
    assert.match(log, /ABSTRACT-REFUSED/, body);
    assert.ok(!log.includes("ABSTRACT-REACHED"));
    assert.deepEqual(reached, []);
  } finally {
    server.close();
    await client.close();
  }
});

test("unit: the broker's death stops the harness, and its slot frees only once the harness is gone", { skip }, async () => {
  const w = world({}, 'touch "$E2E_RUN/started"; sleep 30');
  const broker = spawn(process.execPath, [SERVE, SERVER, JSON.stringify(w.deps)], { stdio: ["pipe", "ignore", "ignore"] });
  const send = (m: object): boolean => broker.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  send({ id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  send({ method: "notifications/initialized" });
  send({ id: 1, method: "tools/call", params: { name: "run", arguments: req({ timeout_sec: 60 }) } });
  const started = (): boolean => existsSync(join(w.state, "campaigns")) &&
    readdirSync(join(w.state, "campaigns")).some((c) => ["new", "old"].some((a) => existsSync(join(w.state, "campaigns", c, "out/runs/demo", a, "1/started"))));
  for (let i = 0; i < 600 && !started(); i++) await sleep(100);
  assert.ok(started(), "stub claude never started");
  broker.kill("SIGKILL");
  const slots = [join(w.state, "lock"), join(w.state, "slot-1")];
  const t0 = Date.now();
  for (;;) {
    const harness = spawnSync("pgrep", ["-f", `${realpathSync(w.state)}/.*runs`], { encoding: "utf8" }).stdout.trim();
    const locked = slots.some((s) => spawnSync("flock", ["--nonblock", s, "true"]).status !== 0);
    assert.ok(!(harness && !locked), "the harness runs without its slot");
    if (!harness && !locked) break;
    assert.ok(Date.now() - t0 < 15_000, "the harness outlived the broker");
    await sleep(200);
  }
});
