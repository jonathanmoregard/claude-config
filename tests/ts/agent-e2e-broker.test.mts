// node --test 'tests/ts/agent-e2e-broker*.test.mts'
//
// runtime/mcps/agent-e2e-broker. The decision table in agent-e2e-broker-fixtures/cases.json
// runs through the server over stdio, against a real git origin and fakes on the policy path:
// setpriv stands in for the whole unit (it records its argv and writes what a harness would),
// systemctl answers from a file, git records argv and env and then runs the real git.
// Then the scrub, the locks and the shipped config. A real unit (systemd user manager and
// bwrap) runs only in agent-e2e-broker-unit.test.mts.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  accessSync, chmodSync, closeSync, constants, openSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { VERIFY_BINDS } from "../../runtime/mcps/lib/paths.mts";
import { gitRun, type Setup } from "../../runtime/mcps/agent-e2e-broker/mirror.mts";
import { report } from "../../runtime/mcps/agent-e2e-broker/server.mts";
import { findTools, type Host, loadPolicy } from "../../runtime/mcps/agent-e2e-broker/policy.mts";
import { prune, readBeneath, SCRUB_REPORT_LINES, SCRUBBER, scrubRuns, scrubSection } from "../../runtime/mcps/agent-e2e-broker/scrub.mts";
import { connect, connectWith, textOf } from "./_lib/mcp.mts";

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };
interface Case { name: string; set?: Record<string, Json>; unset?: string[]; args?: Record<string, Json>; drop?: string[]; refuse?: string;
  fixture?: string; harness?: Record<string, string>; runtimeMaxSec?: number }
const ROOT = join(import.meta.dirname, "../..");
const HERE = join(ROOT, "runtime/mcps/agent-e2e-broker");
const SERVER = join(HERE, "server.mts");
const cases = JSON.parse(readFileSync(join(import.meta.dirname, "agent-e2e-broker-fixtures/cases.json"), "utf8")) as {
  baseRequest: Record<string, Json>; policy: Case[]; request: Case[]; setup: Case[]; supervisor: string; unitArgv: string[];
  gitOverrides: string[]; gitCalls: string[][]; gitEnv: { local: Record<string, string>; fetch: Record<string, string> };
};

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "agent-e2e-broker-test-")));
after(() => {
  spawnSync("chmod", ["-R", "u+rwx", tmp]);
  rmSync(tmp, { recursive: true, force: true });
});
writeFileSync(join(tmp, "gitconfig"), "[user]\n\tname=t\n\temail=t@t\n[init]\n\tdefaultBranch=master\n");
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: join(tmp, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const FAKE_REDACT = join(ROOT, "tests/stubs/secret-redact-fake");
const TOKEN = "sk-ant-oat01-" + "Q".repeat(40);
const ident = (p: string): string => {
  const st = statSync(p, { bigint: true });
  return `${st.dev}:${st.ino}`;
};
const executable = (p: string): boolean => {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
};
const which = (name: string, dirs: string[]): string => dirs.map((d) => join(d, name)).find(executable) ?? `<no ${name}>`;

/** Replaces every {KEY} whose KEY is in vars, in strings at any depth. */
function fill<T extends Json>(value: T, vars: Record<string, string>): T {
  if (typeof value === "string") return value.replace(/\{([^{}]+)\}/g, (m, k: string) => vars[k] ?? m) as T;
  if (Array.isArray(value)) return value.map((v) => fill(v, vars)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, vars)])) as T;
  return value;
}

interface World {
  root: string; home: string; state: string; origin: string; repo: string; claude: string; bin: string; config: string;
  path: string[]; raw: Record<string, Json>; vars: Record<string, string>; deps: object;
}

let worlds = 0;
/**
 * A home with ~/Repos/needed (the one readOnlyPath), an origin with master and a pushed
 * feat/x, a stub claude, broker state outside the home, and the fake bin. SETPRIV is
 * extra shell the fake unit runs after writing the harness's files; GIT_HOOK runs in
 * the git wrapper before the real git.
 */
function world(opts: { setpriv?: string; gitHook?: string } = {}): World {
  const root = join(tmp, `w${++worlds}`);
  const home = join(root, "home");
  for (const d of ["Repos/needed", "worktrees", ".claude"]) mkdirSync(join(home, d), { recursive: true });
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin], { env: GIT_ENV });
  const repo = join(root, "repo");
  execFileSync("git", ["clone", "-q", origin, repo], { env: GIT_ENV, stdio: "ignore" });
  mkdirSync(join(repo, "runtime/scripts/agent-e2e"), { recursive: true });
  copyFileSync(SCRUBBER, join(repo, "runtime/scripts/agent-e2e/agent_e2e.py"));
  mkdirSync(join(repo, "tests/agent-e2e/demo"), { recursive: true });
  writeFileSync(join(repo, "tests/agent-e2e/demo/prompt.md"), "say hi\n");
  writeFileSync(join(repo, "tests/agent-e2e/demo/setup.sh"), "#!/usr/bin/env bash\n");
  writeFileSync(join(repo, "tests/agent-e2e/demo/check.sh"),
    "#!/usr/bin/env bash\ngrep -q CANDIDATE \"$1/home/.claude/CLAUDE.md\" && { echo cand; exit 0; } || { echo base; exit 1; }\n");
  writeFileSync(join(repo, "runtime/CLAUDE.md"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  git(repo, "push", "-q", "origin", "master");
  git(repo, "switch", "-qc", "feat/x");
  writeFileSync(join(repo, "runtime/CLAUDE.md"), "CANDIDATE\n");
  git(repo, "commit", "-qam", "cand");
  git(repo, "push", "-q", "origin", "feat/x");
  git(repo, "switch", "-q", "master");
  const claude = join(root, "claude");
  writeFileSync(claude, "#!/usr/bin/env bash\necho '{\"type\":\"result\",\"result\":\"hi\",\"is_error\":false,\"total_cost_usd\":0.01}'\n", { mode: 0o755 });
  const bin = join(root, "bin");
  mkdirSync(bin);
  fakeBin(bin, opts);
  const state = join(root, "state/broker");
  const path = [bin, FAKE_REDACT, ...(process.env.PATH ?? "").split(":").filter(isAbsolute)];
  const needed = realpathSync(join(home, "Repos/needed"));
  const raw: Record<string, Json> = {
    version: 1, remoteUrl: `file://${origin}`, stateDir: state, harness: "runtime/scripts/agent-e2e/agent_e2e.py",
    scenarioRoot: "tests/agent-e2e", claudeExecutable: claude, path, models: ["haiku", "sonnet"], maxSamples: 2, maxJobs: 2,
    maxBudgetUsd: 3.0, maxTimeoutSec: 900, maxCallSec: 3600, outputLimitChars: 20000, readOnlyPaths: [needed],
    maxCampaigns: 2, maxQueueSec: 3,
  };
  const tools = Object.fromEntries(["setpriv", "bash", "env", "stat", "systemd-run", "systemctl", "python3"].map((t) => [`TOOL:${t}`, which(t, path)]));
  const vars: Record<string, string> = {
    HOME: home, STATE: state, ORIGIN: origin, CLAUDE: claude, BIN: bin, USER: "tester", POLICY_PATH: path.join(":"),
    REMOTE_PROTOCOL: "file", READ_ONLY: needed, READ_ONLY_IDENT: ident(needed), CLAUDE_DIR: dirname(claude),
    CLAUDE_REAL_DIR: dirname(realpathSync(claude)), SUPERVISOR: cases.supervisor, VERIFY_BINDS_SH: readFileSync(VERIFY_BINDS, "utf8"),
    SCOPE_PY: readFileSync(join(HERE, "scope-abstract-sockets.py"), "utf8"),
    MASTER_SHA: git(repo, "rev-parse", "origin/master"), NEW_SHA: git(repo, "rev-parse", "origin/feat/x"), ...tools,
  };
  const config = join(root, "config.json");
  const w: World = { root, home, state, origin, repo, claude, bin, config, path, raw, vars, deps: { config, home, user: "tester", protocol: "file" } };
  writeConfig(w);
  return w;
}

function fakeBin(bin: string, opts: { setpriv?: string; gitHook?: string }): void {
  writeFileSync(join(bin, "git"), `#!/bin/sh
{ printf '%s\\0' "$@"; printf '\\001'; env -0; printf '\\002'; } >> ${bin}/git.calls
${opts.gitHook ?? ""}
exec ${REAL_GIT} "$@"
`, { mode: 0o755 });
  writeFileSync(join(bin, "systemctl"), `#!/bin/sh
printf '%s ' "$@" >> ${bin}/systemctl.calls; echo >> ${bin}/systemctl.calls
state=inactive; [ -f ${bin}/unit-state ] && state=$(cat ${bin}/unit-state)
for a; do [ -f "${bin}/unit-state-$a" ] && state=$(cat "${bin}/unit-state-$a"); done
case "$*" in *show*) echo "$state" ;; esac
exit 0
`, { mode: 0o755 });
  writeFileSync(join(bin, "setpriv"), `#!/bin/sh
printf '%s\\0' "$0" "$@" > ${bin}/setpriv.argv
env -0 > ${bin}/setpriv.env
prev=; out=; n=1; scen=; log=
for a; do
  case $prev in --out) out=$a ;; --n) n=$a ;; run) scen=\${a##*/} ;; esac
  case $a in StandardOutput=append:*) log=\${a#StandardOutput=append:} ;; esac
  prev=$a
done
for arm in new old; do
  i=1
  while [ $i -le $n ]; do
    d=$out/$scen/$arm/$i; mkdir -p "$d"
    printf '{"arm":"%s","run":%s,"verdict":"PASS","cost_usd":0.01,"seconds":2,"why":"ok"}' $arm $i > "$d/verdict.json"
    printf 'hi from %s\\n' $arm > "$d/final.txt"
    i=$((i+1))
  done
done
echo "| new | 1 | 0 | 0 |" >> "$log"
${opts.setpriv ?? ""}
exit 0
`, { mode: 0o755 });
}

function writeConfig(w: World, set: Record<string, Json> = {}, unset: string[] = []): void {
  const body = fill({ ...w.raw, ...set }, w.vars) as Record<string, Json>;
  for (const k of unset) delete body[k];
  writeFileSync(w.config, JSON.stringify({ agentE2eBroker: body }));
}

function gitCalls(w: World): { argv: string[]; env: Record<string, string> }[] {
  const file = join(w.bin, "git.calls");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\x02").filter(Boolean).map((rec) => {
    const [argv = "", env = ""] = rec.split("\x01");
    const vars = env.split("\0").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]);
    return { argv: argv.split("\0").slice(0, -1), env: Object.fromEntries(vars.filter(([k]) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(k!))) };
  });
}

const request = (c: Case, vars: Record<string, string>): Record<string, Json> => {
  const args = fill({ ...cases.baseRequest, ...c.args }, vars);
  for (const k of c.drop ?? []) delete args[k];
  return args;
};
const campaignsOf = (w: World): string[] => (existsSync(join(w.state, "campaigns")) ? readdirSync(join(w.state, "campaigns")) : []);
const slots = (w: World): string[] => [join(w.state, "lock"), join(w.state, "slot-1")];
/** True when nothing holds PATH's flock. */
const free = (path: string): boolean => spawnSync("flock", ["--nonblock", path, "true"]).status === 0;
/** Holds PATH's flock until release() is called. */
async function hold(path: string): Promise<{ release: () => void }> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const p = spawn("flock", [path, "sleep", "300"], { stdio: "ignore", detached: true });
  while (free(path)) await sleep(20);
  return { release: () => process.kill(-p.pid!, "SIGKILL") };
}
const LONG = { timeout: 600_000 };

test("cases: every policy refusal names the key it refused, and nothing runs", async () => {
  const w = world();
  const client = await connectWith(SERVER, w.deps);
  try {
    for (const c of cases.policy) {
      writeConfig(w, c.set, c.unset);
      const res = await client.callTool({ name: "run", arguments: request(c, w.vars) });
      assert.equal(res.isError, true, `${c.name}: ${textOf(res)}`);
      assert.match(textOf(res), new RegExp(c.refuse!, "m"), c.name);
    }
    assert.deepEqual(gitCalls(w), []);
    assert.equal(existsSync(w.state), false);
  } finally {
    await client.close();
  }
});

test("cases: requests are refused by the rule they break, or run with the argv they ask for", async () => {
  const w = world();
  const client = await connectWith(SERVER, w.deps);
  try {
    for (const c of cases.request) {
      writeConfig(w, c.set);
      rmSync(join(w.bin, "setpriv.argv"), { force: true });
      const before = gitCalls(w).length;
      const res = await client.callTool({ name: "run", arguments: request(c, w.vars) }, LONG);
      if (c.refuse) {
        assert.equal(res.isError, true, `${c.name}: ${textOf(res)}`);
        assert.match(textOf(res), new RegExp(c.refuse, "m"), c.name);
        assert.equal(gitCalls(w).length, before, `${c.name} ran git`);
        continue;
      }
      assert.equal(res.isError, undefined, `${c.name}: ${textOf(res)}`);
      const campaign = /^output: (\S+)\/out$/m.exec(textOf(res))?.[1];
      assert.ok(campaign, textOf(res));
      const argv = readFileSync(join(w.bin, "setpriv.argv"), "utf8").split("\0").slice(0, -1);
      const args = request(c, w.vars);
      const vars = {
        ...w.vars, CAMPAIGN: campaign, CAMPAIGN_NAME: campaign.split("/").pop()!, RUNTIME_MAX_SEC: String(c.runtimeMaxSec),
        OLD_SHA: args.old_ref === "origin/master" ? w.vars.MASTER_SHA! : String(args.old_ref),
      };
      const expected = fill(cases.unitArgv, { ...vars, "--jobs": "1", "--budget": "3", "--timeout": "900", ...c.harness });
      assert.deepEqual(argv, expected, c.name);
    }
  } finally {
    await client.close();
  }
});

test("a campaign: git runs only on the broker's mirror, with the fixed argv and a scrubbed env", async () => {
  const w = world();
  const client = await connectWith(SERVER, w.deps);
  try {
    const res = await client.callTool({ name: "run", arguments: cases.baseRequest }, LONG);
    // The unit's supervisor gets the broker's own environment, never the caller's.
    const supervisorEnv = Object.fromEntries(readFileSync(join(w.bin, "setpriv.env"), "utf8").split("\0").filter(Boolean)
      .map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
    for (const shellOwn of ["PWD", "SHLVL", "_", "OLDPWD"]) delete supervisorEnv[shellOwn];
    assert.deepEqual(supervisorEnv, {
      HOME: w.home, USER: "tester", LOGNAME: "tester", PATH: w.path.join(":"), LANG: "C.UTF-8", XDG_RUNTIME_DIR: `/run/user/${process.getuid!()}`,
    });
    const campaign = /^output: (\S+)\/out$/m.exec(textOf(res))?.[1] ?? "";
    const vars = { ...w.vars, CAMPAIGN: campaign };
    const calls = gitCalls(w);
    assert.deepEqual(calls.map((c) => c.argv), cases.gitCalls.map((c) => [...cases.gitOverrides, ...fill(c, vars)]));
    const local = fill(cases.gitEnv.local, vars);
    calls.forEach((c, i) => assert.deepEqual(c.env, i === 1 ? { ...local, ...fill(cases.gitEnv.fetch, vars) } : local, c.argv.join(" ")));
  } finally {
    await client.close();
  }
});

test("a campaign: the response, the files it leaves, and the harness checkout gone", async () => {
  const w = world();
  const client = await connectWith(SERVER, w.deps);
  try {
    const res = await client.callTool({ name: "run", arguments: { ...cases.baseRequest, n: 2, jobs: 2, timeout_sec: 60 } }, LONG);
    const body = textOf(res);
    const campaign = /^output: (\S+)\/out$/m.exec(body)?.[1] ?? "";
    const lines = body.split("\n");
    assert.equal(lines[0], "agent-e2e campaign `demo` model=haiku n=2 jobs=2 budget=$3 timeout=60s");
    assert.deepEqual(lines.slice(1, 4), [`harness = origin/master = ${w.vars.MASTER_SHA}`,
      `old = origin/master = ${w.vars.MASTER_SHA}`, `new = origin/feat/x = ${w.vars.NEW_SHA}`]);
    assert.ok(body.includes("| new | 1 | 0 | 0 |\n--- per run ---\n- new#1 PASS ($0.01, 2s): ok\n"), body);
    assert.ok(body.includes(`  run dir: ${campaign}/out/runs/demo/old/2\n  final.txt: "hi from old"`), body);
    assert.ok(body.endsWith("--- harness exit 0 ---"), body);
    assert.match(campaign, new RegExp(`^${w.state}/campaigns/\\d{8}T\\d{6}Z-demo-${w.vars.NEW_SHA!.slice(0, 8)}-`));
    assert.deepEqual(readdirSync(campaign).sort(), ["harness.err", "harness.out", "out", "scenarios", "scrubbed"]);
    assert.equal(lstatSync(campaign).mode & 0o777, 0o700);
    for (const slot of slots(w)) assert.ok(free(slot), slot);
    assert.ok(free(join(w.state, "mirror.lock")));
  } finally {
    await client.close();
  }
});

/** Fixtures for cases.setup: each changes a fresh world before its one call. */
const FIXTURES: Record<string, (w: World) => Promise<(() => void) | void>> = {
  "claude-not-executable": async (w) => chmodSync(w.claude, 0o644),
  "empty-path": async (w) => {
    mkdirSync(join(w.root, "empty"));
    writeConfig(w, { path: [join(w.root, "empty")] });
  },
  "open-state-dir": async (w) => {
    mkdirSync(w.state, { recursive: true });
    chmodSync(w.state, 0o755);
  },
  "slots-held": async (w) => {
    const held = await Promise.all(slots(w).map(hold));
    return () => held.forEach((p) => p.release());
  },
  "mirror-held": async (w) => {
    const held = await hold(join(w.state, "mirror.lock"));
    return () => held.release();
  },
  "slot-symlink": async (w) => {
    mkdirSync(w.state, { recursive: true, mode: 0o700 });
    writeFileSync(join(w.root, "owner-file"), "OWNER-DATA\n");
    symlinkSync(join(w.root, "owner-file"), join(w.state, "lock"));
    return () => assert.equal(readFileSync(join(w.root, "owner-file"), "utf8"), "OWNER-DATA\n");
  },
  "lock-symlink": async (w) => {
    mkdirSync(w.state, { recursive: true, mode: 0o700 });
    writeFileSync(join(w.root, "owner-file"), "OWNER-DATA\n");
    symlinkSync(join(w.root, "owner-file"), join(w.state, "mirror.lock"));
    return () => assert.equal(readFileSync(join(w.root, "owner-file"), "utf8"), "OWNER-DATA\n");
  },
  "origin-gone": async (w) => writeConfig(w, { remoteUrl: `file://${w.root}/gone.git` }),
  "unpushed-sha": async (w) => {
    git(w.repo, "switch", "-qc", "local");
    writeFileSync(join(w.repo, "runtime/CLAUDE.md"), "local\n");
    git(w.repo, "commit", "-qam", "local");
    w.vars.CASE_REF = git(w.repo, "rev-parse", "HEAD");
  },
  "deleted-branch-sha": async (w) => {
    git(w.repo, "switch", "-qc", "gone");
    writeFileSync(join(w.repo, "runtime/CLAUDE.md"), "gone\n");
    git(w.repo, "commit", "-qam", "gone");
    git(w.repo, "push", "-q", "origin", "gone");
    w.vars.CASE_REF = git(w.repo, "rev-parse", "HEAD");
    const client = await connectWith(SERVER, w.deps);
    await client.callTool({ name: "run", arguments: { ...cases.baseRequest, scenario: "absent", new_ref: "origin/gone" } });
    await client.close();
    git(w.repo, "push", "-q", "origin", "--delete", "gone");
  },
  "planted-ref": async (w) => {
    git(w.repo, "commit", "-q", "--allow-empty", "-m", "planted");
    git(w.repo, "update-ref", "refs/remotes/origin/zz", "HEAD");
  },
  "no-harness": async (w) => {
    git(w.repo, "rm", "-q", "runtime/scripts/agent-e2e/agent_e2e.py");
    git(w.repo, "commit", "-qm", "no harness");
    git(w.repo, "push", "-q", "origin", "master");
  },
};

for (const c of cases.setup) {
  test(`cases: setup refuses: ${c.name}, and leaves no campaign and no slot held`, async () => {
    const w = world();
    const check = c.fixture ? await FIXTURES[c.fixture]!(w) : undefined;
    const args = request(c, w.vars);
    if (w.vars.CASE_REF) args.old_ref = w.vars.CASE_REF;
    const client = await connectWith(SERVER, w.deps);
    const t0 = Date.now();
    try {
      const res = await client.callTool({ name: "run", arguments: args }, LONG);
      assert.equal(res.isError, true, textOf(res));
      assert.match(textOf(res), new RegExp(c.refuse!, "m"));
      if (c.fixture === "slots-held") assert.ok(Date.now() - t0 >= 3000, "gave up before maxQueueSec");
      if (c.fixture === "mirror-held") assert.ok(Date.now() - t0 < 5000, "the mirror wait did not share the queue deadline");
      check?.();
      assert.deepEqual(campaignsOf(w), []);
      if (c.fixture !== "slots-held" && c.fixture !== "slot-symlink" && existsSync(w.state)) for (const s of slots(w)) assert.ok(free(s), s);
    } finally {
      await client.close();
    }
  });
}

test("the planted checkout's git config never runs: git only ever touches the mirror", async () => {
  const w = world();
  const canary = join(w.root, "planted-ran");
  git(w.repo, "config", "core.fsmonitor", `touch ${canary}; false`);
  git(w.repo, "config", "core.hooksPath", w.root);
  const client = await connectWith(SERVER, w.deps);
  try {
    await client.callTool({ name: "run", arguments: { ...cases.baseRequest, scenario: "absent" } });
    assert.equal(existsSync(canary), false);
    for (const c of gitCalls(w)) assert.ok(!c.argv.includes(w.repo), c.argv.join(" "));
  } finally {
    await client.close();
  }
});

// Each setup git step, named by one exact argv element. old_ref is a commit, so the
// commit path of the ref check runs too.
const STEPS = ["init", "fetch", "refs/remotes/origin/master^{commit}", "{MASTER_SHA}^{commit}", "--contains",
  "refs/remotes/origin/feat/x^{commit}", "{NEW_SHA}:tests/agent-e2e/demo/prompt.md", "{NEW_SHA}:tests/agent-e2e/demo/check.sh",
  "archive", "clone", "checkout"];

test("a cancel at any setup step starts no further git and leaves no campaign", async () => {
  for (const step of STEPS) {
    const w = world();
    const real = fill(step, w.vars);
    fakeBin(w.bin, { gitHook: `for a; do [ "$a" = '${real}' ] && { touch ${join(tmp, "at-step")}; sleep 1; }; done` });
    rmSync(join(tmp, "at-step"), { force: true });
    const client = await connectWith(SERVER, w.deps);
    const ac = new AbortController();
    const call = client.callTool({ name: "run", arguments: { ...cases.baseRequest, old_ref: w.vars.MASTER_SHA! } }, { signal: ac.signal, timeout: 60_000 });
    call.catch(() => {});
    while (!existsSync(join(tmp, "at-step"))) await sleep(20);
    ac.abort();
    await sleep(2000);
    const calls = gitCalls(w);
    assert.ok(calls.at(-1)?.argv.includes(real), `${step}: ran ${calls.at(-1)?.argv.join(" ")} after the cancel`);
    assert.deepEqual(campaignsOf(w), [], step);
    for (const s of slots(w)) assert.ok(free(s), `${step}: ${s} held`);
    assert.equal(existsSync(join(w.bin, "setpriv.argv")), false, step);
    await client.close();
  }
});

test("a cancel while every slot is busy stops the wait, and nothing runs after", async () => {
  const w = world();
  writeConfig(w, { maxQueueSec: 120 });
  const held = await Promise.all(slots(w).map(hold));
  const client = await connectWith(SERVER, w.deps);
  try {
    const ac = new AbortController();
    const call = client.callTool({ name: "run", arguments: cases.baseRequest }, { signal: ac.signal, timeout: 60_000 });
    call.catch(() => {});
    await sleep(2500);
    ac.abort();
    await sleep(2500);
    held.forEach((p) => p.release());
    await sleep(2500);
    assert.deepEqual(gitCalls(w), []);
    assert.equal(existsSync(join(w.state, "mirror.lock")), false, "took a slot after the cancel");
    for (const s of slots(w)) assert.ok(free(s), s);
  } finally {
    await client.close();
  }
});

test("a campaign waits for a slot, then runs", async () => {
  const w = world();
  const held = await Promise.all(slots(w).map(hold));
  setTimeout(() => held.forEach((p) => p.release()), 1000);
  const client = await connectWith(SERVER, w.deps);
  try {
    const res = await client.callTool({ name: "run", arguments: cases.baseRequest }, LONG);
    assert.ok(textOf(res).endsWith("--- harness exit 0 ---"), textOf(res));
  } finally {
    await client.close();
  }
});

test("a cancel while the unit runs signals the supervisor's group, and the campaign is still scrubbed", async () => {
  const w = world({ setpriv: `trap 'echo TERM > ${tmp}/term-seen; exit 143' TERM; touch ${tmp}/unit-up; sleep 30 & wait` });
  const client = await connectWith(SERVER, w.deps);
  try {
    const ac = new AbortController();
    const call = client.callTool({ name: "run", arguments: cases.baseRequest }, { signal: ac.signal, timeout: 60_000 });
    call.catch(() => {});
    while (!existsSync(join(tmp, "unit-up"))) await sleep(20);
    ac.abort();
    for (let i = 0; i < 100 && !existsSync(join(tmp, "term-seen")); i++) await sleep(50);
    assert.ok(existsSync(join(tmp, "term-seen")), "the supervisor never got SIGTERM");
    const [name] = campaignsOf(w);
    for (let i = 0; i < 100 && !existsSync(join(w.state, "campaigns", name!, "scrubbed")); i++) await sleep(50);
    assert.ok(existsSync(join(w.state, "campaigns", name!, "scrubbed")));
    for (let i = 0; i < 100 && !slots(w).every(free); i++) await sleep(50);
    for (const s of slots(w)) assert.ok(free(s), s);
  } finally {
    await client.close();
  }
});

test("a token the unit wrote is redacted on disk and in the response", async () => {
  const w = world({ setpriv: `echo "new#1 PASS saw ${TOKEN}" >> "$log"; echo "${TOKEN}" >&2` });
  const client = await connectWith(SERVER, w.deps);
  try {
    const res = await client.callTool({ name: "run", arguments: cases.baseRequest }, LONG);
    const body = textOf(res);
    assert.ok(!body.includes(TOKEN), body);
    assert.match(body, /\[REDACTED:anthropic-token:/);
    const campaign = /^output: (\S+)\/out$/m.exec(body)?.[1] ?? "";
    assert.ok(!readFileSync(join(campaign, "harness.out"), "utf8").includes(TOKEN));
  } finally {
    await client.close();
  }
});

test("report scans final.txt as written, so a token after a line break is redacted", async () => {
  const out = mkdtempSync(join(tmpdir(), "report-"));
  const dir = join(out, "runs/demo/new/1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "verdict.json"), JSON.stringify({ arm: "new", run: 1, verdict: "PASS", cost_usd: 0.01, seconds: 2, why: "ok" }));
  writeFileSync(join(dir, "final.txt"), `answer\n${TOKEN}\n`);
  const host = { tools: { "secret-redact": join(FAKE_REDACT, "secret-redact") } } as unknown as Host;
  const lines = await report(host, out, { scenario: "demo", n: 1 } as never);
  assert.ok(!lines.includes(TOKEN), lines);
  assert.match(lines, /\[REDACTED:anthropic-token:/);
});

test("a failed scan of the response withholds it", async () => {
  const w = world({ setpriv: "echo FAIL-THE-SCAN >&2" });
  const client = await connectWith(SERVER, w.deps);
  try {
    const body = textOf(await client.callTool({ name: "run", arguments: cases.baseRequest }, LONG));
    assert.match(body, /^\[agent-e2e-broker\] response withheld: the secret scan failed \(.*\); runs: \S+\/out$/);
  } finally {
    await client.close();
  }
});

test("a log the scanner refuses is withheld on disk, and so is the response that quotes it", async () => {
  const w = world({ setpriv: 'echo FAIL-THE-SCAN >> "${log%.out}.err"' });
  const client = await connectWith(SERVER, w.deps);
  try {
    const body = textOf(await client.callTool({ name: "run", arguments: cases.baseRequest }, LONG));
    const campaign = /; runs: (\S+)\/out$/.exec(body)?.[1] ?? "";
    assert.match(body, /^\[agent-e2e-broker\] response withheld/);
    assert.match(readFileSync(join(campaign, "harness.err"), "utf8"), /^\[agent-e2e-broker\] withheld: not scanned for secrets/);
    assert.ok(readFileSync(join(campaign, "harness.out"), "utf8").includes("| new |"));
    assert.equal(existsSync(join(campaign, "scrubbed")), false);
  } finally {
    await client.close();
  }
});

test("the response is cut at outputLimitChars, naming the output dir", async () => {
  const w = world({ setpriv: 'head -c 5000 /dev/zero | tr "\\0" x >> "$log"' });
  writeConfig(w, { outputLimitChars: 1000 });
  const client = await connectWith(SERVER, w.deps);
  try {
    const body = textOf(await client.callTool({ name: "run", arguments: cases.baseRequest }, LONG));
    const cut = /\n\[agent-e2e-broker\] output truncated; see \S+\/out$/.exec(body);
    assert.equal(cut?.index, 1000, body.slice(-200));
  } finally {
    await client.close();
  }
});

test("run files the unit wrote are read without following links, blocking on fifos, or reading them whole", async () => {
  const canary = join(tmp, "canary");
  writeFileSync(canary, "CANARY-OUTSIDE-RUN-DIR\n");
  const w = world({ setpriv: `r=$out/demo/new/1; ln -sf ${canary} "$r/final.txt"; r=$out/demo/old/1; rm "$r/final.txt"; mkfifo "$r/final.txt"
ln -s ${canary} "$out/demo/new/1x"; truncate -s 3G "$log"` });
  const client = await connectWith(SERVER, w.deps);
  try {
    const body = textOf(await client.callTool({ name: "run", arguments: cases.baseRequest }, LONG));
    assert.ok(!body.includes("CANARY-OUTSIDE-RUN-DIR"), body);
    assert.ok(body.endsWith("--- harness exit 0 ---") || body.includes("output truncated"), body.slice(-300));
    assert.ok(body.length < 21000);
  } finally {
    await client.close();
  }
});

test("the sweep scrubs a settled campaign once, and its report leads the response", async () => {
  const w = world({ setpriv: 'mkdir -p "$out/demo/new/1/home/.ssh/l"; chmod 000 "$out/demo/new/1/home/.ssh/l"' });
  const settled = join(w.state, "campaigns/00-settled/out/runs/sc/new/1/home");
  mkdirSync(join(settled, ".ssh/l"), { recursive: true, mode: 0o700 });
  chmodSync(w.state, 0o700);
  chmodSync(join(w.state, "campaigns"), 0o700);
  writeFileSync(join(settled, ".claude.json"), "s\n");
  chmodSync(join(settled, ".ssh/l"), 0);
  const live = join(w.state, "campaigns/01-live/out/runs/sc/new/1/home");
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, ".claude.json"), "s\n");
  writeFileSync(join(w.bin, "unit-state-claude-agent-e2e-01-live.service"), "active\n");
  const client = await connectWith(SERVER, w.deps);
  try {
    const body = textOf(await client.callTool({ name: "run", arguments: cases.baseRequest }, LONG));
    const head = body.split("harness = origin/master")[0]!;
    assert.match(head, /00-settled\/out\/runs incomplete/);
    const campaign = /^output: (\S+)\/out$/m.exec(body)?.[1] ?? "";
    assert.ok(head.includes(`${campaign}/out/runs incomplete`), head);
    assert.equal(existsSync(join(settled, ".claude.json")), false);
    assert.ok(existsSync(join(live, ".claude.json")), "scrubbed a campaign whose unit still runs");
    const again = textOf(await client.callTool({ name: "run", arguments: cases.baseRequest }, LONG));
    assert.match(again.split("harness = origin/master")[0]!, /00-settled\/out\/runs still incomplete, as reported before/);
  } finally {
    await client.close();
  }
});

test("a unit still active after the wait is scrubbed best-effort and left unmarked for the sweep", async () => {
  const w = world({ setpriv: `echo active > ${"${0%/*}"}/unit-state` });
  const client = await connectWith(SERVER, w.deps);
  try {
    const body = textOf(await client.callTool({ name: "run", arguments: cases.baseRequest }, LONG));
    assert.match(body, /still active; left for the sweep/);
    const campaign = /^output: (\S+)\/out$/m.exec(body)?.[1] ?? "";
    assert.equal(existsSync(join(campaign, "scrubbed")), false);
    assert.match(readFileSync(join(w.bin, "systemctl.calls"), "utf8"), /--user show -p ActiveState --value claude-agent-e2e-\S+\.service/);
  } finally {
    await client.close();
  }
});

function runTree(runs: string): string {
  const home = join(runs, "sc/new/1/home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude.json"), "s\n");
  symlinkSync("/etc/hostname", join(home, ".claude/.credentials.json"));
  writeFileSync(join(home, "notes.md"), "keep\n");
  return home;
}
const scrubHost = async (): Promise<Host> => {
  const w = world();
  const policy = loadPolicy(w.config, w.home, "file");
  return { policy, tools: findTools(policy.path), home: w.home, user: "tester" };
};

test("scrub: the scrubber is the deployed harness beside this server", () => {
  assert.equal(realpathSync(SCRUBBER), realpathSync(join(ROOT, "runtime/scripts/agent-e2e/agent_e2e.py")));
});

test("scrub: strips account material from runs a killed unit left; no runs dir is no error", async () => {
  const host = await scrubHost();
  const runs = join(tmp, "scrub-1/runs");
  const home = runTree(runs);
  assert.equal(await scrubRuns(host, runs), "");
  assert.deepEqual(readdirSync(home, { recursive: true }).sort(), [".claude", "notes.md"]);
  assert.equal(await scrubRuns(host, join(tmp, "scrub-1/none")), "");
});

test("scrub: one that dies locks runs (mode 000) until a later one completes", async () => {
  const host = await scrubHost();
  const runs = join(tmp, "scrub-2/runs");
  const home = runTree(runs);
  const hang = join(tmp, "scrub-2/hang.py");
  writeFileSync(hang, "import time\ntime.sleep(30)\n");
  assert.match(await scrubRuns(host, runs, { scrubber: hang, timeoutSec: 1 }), /locked \(mode 000\) until a later scrub completes/);
  assert.equal(statSync(runs).mode & 0o777, 0);
  assert.equal(await scrubRuns(host, runs), "");
  assert.equal(statSync(runs).mode & 0o777, 0o700);
  assert.equal(existsSync(join(home, ".claude.json")), false);
});

test("scrub: a report names a bounded number of entries", async () => {
  const host = await scrubHost();
  const runs = join(tmp, "scrub-3/runs");
  const home = runTree(runs);
  for (let i = 0; i < 30; i++) {
    mkdirSync(join(home, `.ssh/k_${i}`), { recursive: true });
    writeFileSync(join(home, `.ssh/k_${i}/f`), "s\n");
    chmodSync(join(home, `.ssh/k_${i}`), 0);
  }
  const lines = (await scrubRuns(host, runs)).split("\n");
  assert.equal(lines.length, 1 + SCRUB_REPORT_LINES + 1, lines.join("\n"));
  assert.match(lines.at(-1)!, /^\.\.\. \d+ more; `scrub /);
});

test("scrub: the section leading a response is capped", () => {
  const section = scrubSection("a".repeat(4000), "b".repeat(100), "");
  assert.equal(section, `${"a".repeat(4000)}\n${"b".repeat(100)}`.slice(0, 4000) + "\n[agent-e2e-broker] scrub reports cut");
  assert.equal(scrubSection("", "x"), "x");
});

test("readBeneath: no link followed, no fifo opened for reading, at most the limit read", () => {
  const root = join(tmp, "beneath");
  mkdirSync(join(root, "d"), { recursive: true });
  const outside = join(tmp, "beneath-outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "f"), "CANARY");
  symlinkSync(join(outside, "f"), join(root, "d/link"));
  symlinkSync(outside, join(root, "dirlink"));
  spawnSync("mkfifo", [join(root, "d/fifo")]);
  writeFileSync(join(root, "d/big"), `${"a".repeat(1000)}${"b".repeat(100)}`);
  assert.equal(readBeneath(root, "d/link"), "[d/link: not read: ELOOP]");
  assert.equal(readBeneath(root, "dirlink/f"), "[dirlink/f: not read: ENOTDIR]");
  assert.equal(readBeneath(root, "d/fifo"), "[d/fifo: not a regular file; not read]");
  assert.equal(readBeneath(root, "d/big", { limit: 100 }), "b".repeat(100));
  assert.equal(readBeneath(root, "d/big", { limit: 10, tail: false }), "a".repeat(10));
  assert.equal(readBeneath(root, "d/none"), "");
});

test("prune: removes an expired campaign the scrub could not empty, never following a link out", () => {
  const campaigns = join(tmp, "prune");
  const home = join(campaigns, "c-old/out/runs/sc/new/1/home");
  mkdirSync(join(home, ".ssh/k"), { recursive: true });
  writeFileSync(join(home, ".ssh/k/f"), "s\n");
  chmodSync(join(home, ".ssh/k"), 0);
  const outside = join(tmp, "prune-outside");
  mkdirSync(outside);
  chmodSync(outside, 0o500);
  symlinkSync(outside, join(home, "link"));
  mkdirSync(join(campaigns, "c-new"));
  const old = Date.now() / 1000 - 7 * 86400 - 60;
  utimesSync(join(campaigns, "c-old"), old, old);
  prune(campaigns);
  assert.deepEqual(readdirSync(campaigns), ["c-new"]);
  assert.equal(statSync(outside).mode & 0o777, 0o500, "followed a link");
});

/** A Setup on a fresh world's mirror dir, holding the mirror lock through flock(1) on fd 3. */
async function setupFor(): Promise<{ s: Setup; w: World; lock: string }> {
  const w = world();
  const policy = loadPolicy(w.config, w.home, "file");
  mkdirSync(policy.stateDir, { recursive: true, mode: 0o700 });
  const lockFd = openSync(policy.lock, "a+");
  execFileSync("flock", ["--exclusive", "3"], { stdio: ["ignore", "ignore", "ignore", lockFd] });
  return { s: { policy, tools: findTools(policy.path), home: w.home, user: "tester", lockFd, signal: new AbortController().signal }, w, lock: policy.lock };
}

test("git: a timed-out git takes its whole process group with it", async () => {
  const { s, w } = await setupFor();
  const marker = join(w.root, "child-alive");
  await assert.rejects(gitRun(s, ["-c", `alias.stall=!sh -c 'sleep 3; touch ${marker}' & sleep 30`, "stall"], { timeoutSec: 1 }), /timed out/);
  await sleep(3500);
  assert.equal(existsSync(marker), false, "git's child outlived the timeout");
});

test("git: descendants of git inherit the mirror lock and keep it past the broker's own fd", async () => {
  const { s, lock } = await setupFor();
  await gitRun(s, ["-c", "alias.bg=!sleep 3 </dev/null >/dev/null 2>&1 &", "bg"], { timeoutSec: 10 });
  closeSync(s.lockFd);
  assert.equal(free(lock), false, "the lock went with the broker's fd");
});

test("git: when the broker dies, a stalled git frees the mirror lock soon after its timeout", async () => {
  const w = world();
  const started = join(w.root, "git-started");
  const prog = `import { openSync } from "node:fs"; import { execFileSync } from "node:child_process";
const { loadPolicy, findTools } = await import(${JSON.stringify(join(HERE, "policy.mts"))});
const { gitRun } = await import(${JSON.stringify(join(HERE, "mirror.mts"))});
const policy = loadPolicy(${JSON.stringify(w.config)}, ${JSON.stringify(w.home)}, "file");
execFileSync("mkdir", ["-p", "-m", "700", policy.stateDir]);
const lockFd = openSync(policy.lock, "a+");
execFileSync("flock", ["--exclusive", "3"], { stdio: ["ignore", "ignore", "ignore", lockFd] });
await gitRun({ policy, tools: findTools(policy.path), home: "/nonexistent", user: "tester", lockFd, signal: new AbortController().signal },
  ["-c", "alias.stall=!touch ${started}; sleep 60", "stall"], { timeoutSec: 2 });`;
  const broker = spawn(process.execPath, ["--input-type=module", "-e", prog], { stdio: "ignore" });
  while (!existsSync(started)) await sleep(20);
  broker.kill("SIGKILL");
  const lock = join(w.state, "mirror.lock");
  const t0 = Date.now();
  while (!free(lock) && Date.now() - t0 < 10_000) await sleep(100);
  assert.ok(free(lock), "a stalled git kept the mirror lock long past its timeout");
});

test("server: the real entry lists `run` with the fields agents call it with, and refuses a bad scenario", async () => {
  const client = await connect([SERVER]);
  try {
    const [tool, ...rest] = (await client.listTools()).tools;
    assert.equal(rest.length, 0);
    assert.equal(tool?.name, "run");
    const schema = tool!.inputSchema as unknown as { properties: Record<string, { type: string; description: string }>; required: string[]; additionalProperties: boolean };
    assert.deepEqual(Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, [v.type, v.description]])), {
      scenario: ["string", "Directory name under tests/agent-e2e."],
      old_ref: ["string", "Baseline config, e.g. origin/master."],
      new_ref: ["string", "Candidate config, e.g. origin/feat/x."],
      model: ["string", "Model alias for the agent under test."],
      n: ["integer", "Samples per arm (default 1)."],
      jobs: ["integer", "Parallel runs (default 1)."],
      budget_usd: ["number", "Per-run --max-budget-usd cap."],
      timeout_sec: ["integer", "Per-run timeout in seconds."],
    });
    assert.deepEqual(schema.required.sort(), ["model", "new_ref", "old_ref", "scenario"]);
    assert.equal(schema.additionalProperties, false);
    const res = await client.callTool({ name: "run", arguments: { ...cases.baseRequest, scenario: "../etc" } });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /scenario/);
  } finally {
    await client.close();
  }
});

const PRE_SLOT_POLICY_KEYS = ["version", "remoteUrl", "stateDir", "harness", "scenarioRoot", "claudeExecutable", "path", "models",
  "maxSamples", "maxJobs", "maxBudgetUsd", "maxTimeoutSec", "maxCallSec", "outputLimitChars", "readOnlyPaths"];
const shipped = (): Record<string, Json> =>
  (JSON.parse(readFileSync(join(HERE, "config.json"), "utf8")) as { agentE2eBroker: Record<string, Json> }).agentE2eBroker;

test("shipped config: adds no key a broker still running older code would refuse", () => {
  // Such a broker re-reads config.json on every call; new keys stay optional, with defaults.
  assert.deepEqual(Object.keys(shipped()).filter((k) => !PRE_SLOT_POLICY_KEYS.includes(k)), []);
});

test("shipped config: names this repo's harness and scenarios, and an https remote", () => {
  const raw = shipped();
  assert.ok(statSync(join(ROOT, String(raw.harness))).isFile());
  assert.ok(statSync(join(ROOT, String(raw.scenarioRoot))).isDirectory());
  assert.match(String(raw.remoteUrl), /^https:\/\//);
});

test("shipped config: broker state lies outside every sandbox write root", () => {
  const settings = JSON.parse(readFileSync(join(ROOT, "runtime/settings.json"), "utf8")) as {
    permissions: { allow: string[]; additionalDirectories?: string[] }; sandbox: { filesystem: { allowWrite: string[] } };
  };
  const home = userInfo().homedir;
  const writable = [...settings.sandbox.filesystem.allowWrite, ...(settings.permissions.additionalDirectories ?? []), "/tmp",
    ...settings.permissions.allow.filter((r) => /^(Edit|Write)\(/.test(r)).map((r) => r.slice(r.indexOf("(") + 1, -1))];
  const roots = writable.map((e) => (e.startsWith("//") ? e.slice(1) : e).replace(/^~(?=\/|$)/, home).replace(/\/\*\*$/, ""));
  const state = String(shipped().stateDir);
  for (const root of roots) assert.ok(state !== root && !state.startsWith(`${root.replace(/\/$/, "")}/`), `${state} is under ${root}`);
});

test("shipped config: the client timeout covers the queue wait, setup at its worst, and the longest call", async () => {
  const { SETUP_BOUND_SEC } = await import("../../runtime/mcps/agent-e2e-broker/server.mts");
  const raw = shipped();
  const servers = JSON.parse(readFileSync(join(ROOT, "runtime/mcp-servers.json"), "utf8")) as Record<string, { timeout: number }>;
  const need = Number(raw.maxQueueSec ?? 1800) + SETUP_BOUND_SEC + Number(raw.maxCallSec) + 120 + 60 + 10;
  assert.ok(servers.agent_e2e_broker!.timeout >= need * 1000);
});
