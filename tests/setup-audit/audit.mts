// Setup ablation audit: ablation refs, harness driver and report.
//   node tests/setup-audit/audit.mts refs [--behaviours DIR] [--check]
//   node tests/setup-audit/audit.mts run --stage red|green|topup|loo|harm --out ROOT --run-tree DIR [--models fable,opus]
//        [--parallel K] [--jobs J] [--only id1,id2] [--timeout S] [--budget USD] [--quota-stop PCT] [--dry-run]
//   node tests/setup-audit/audit.mts report --out ROOT --run-tree DIR [--models fable,opus] [--md FILE] [--json FILE] [--inventory TSV]
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { buildArms, loadBehaviours, type Arms } from "./behaviours.mts";
import { armName, buildReport, inventoryMarkdown, parseInventory, unitRow } from "./report.mts";
import { N, neverStarted, nextPause, rateGap, readVerdict, removedSkills, tallyRuns } from "./runs.mts";

const BASE = "cd20180dc6dbdc0c27cf35069541def2b6780d8d";
const MODELS: Record<string, string> = { fable: "claude-fable-5-2", opus: "claude-opus-5-6" };
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const QUOTA_FILE = join(homedir(), ".local/state/ai-router/quota/claude.json");
const MAX_RETRIES = 6;

const git = (repo: string, args: string[]): string =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

type Stage = "red" | "green" | "topup" | "loo" | "harm";
const STAGES: Stage[] = ["red", "green", "topup", "loo", "harm"];

interface Call {
  stage: Stage;
  behaviour: string;
  scenario: string;
  model: string;
  arms: { label: string; sha: string; removed: string[] }[];
  n: number;
  /** Top-up only: the stage-1 gap between the arms; the widest gaps run first. */
  gap?: number;
}

const runDir = (root: string, c: Call, sha: string, i: number): string => join(root, c.model, c.scenario, armName(sha), String(i));

function complete(root: string, c: Call): boolean {
  return c.arms.every((a) => Array.from({ length: c.n }, (_, i) => i + 1).every((i) => existsSync(join(runDir(root, c, a.sha, i), "verdict.json"))));
}

/** Deletes this call's never-started runs (pre-registered exception) and returns how many. */
function purgeNeverStarted(c: Call, root: string): number {
  let purged = 0;
  for (const a of c.arms) {
    for (let i = 1; i <= c.n; i++) {
      const run = runDir(root, c, a.sha, i);
      if (readVerdict(run) !== "INCONCLUSIVE") continue;
      const reason = neverStarted(run);
      if (!reason) continue;
      rmSync(run, { recursive: true, force: true });
      logLine(root, `delete ${run}: never started: ${reason}`);
      purged++;
    }
  }
  return purged;
}

interface RunOpts { root: string; runTree: string; jobs: number; timeout: number; budget: number }

const quote = (s: string): string => /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;

function cmdRefs(argv: string[]): number {
  const { values } = parseArgs({ args: argv, options: { behaviours: { type: "string" }, check: { type: "boolean" } } });
  const dir = resolve(values.behaviours ?? join(REPO, "tests/setup-audit/behaviours"));
  const loaded = loadBehaviours(dir, join(REPO, "tests/agent-e2e"), { repo: REPO, base: BASE });
  if (loaded.valid.length + loaded.invalid.length === 0) {
    console.error(`no behaviour files in ${dir}`);
    return 1;
  }
  for (const b of loaded.valid) {
    if (values.check) { console.log(`ok ${b.id} items=${b.items.length}`); continue; }
    const arms = buildArms(REPO, BASE, b);
    git(REPO, ["update-ref", `refs/audit/red/${b.id}`, arms.red]);
    for (const [item, sha] of arms.loo) git(REPO, ["update-ref", `refs/audit/loo/${b.id}/${item}`, sha]);
    console.log(`${b.id} ${arms.red} items=${b.items.length}`);
  }
  reportInvalid(loaded.invalid);
  return loaded.invalid.length ? 1 : 0;
}

async function cmdRun(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      stage: { type: "string" }, out: { type: "string" }, "run-tree": { type: "string" },
      models: { type: "string", default: "fable,opus" }, parallel: { type: "string", default: "4" },
      jobs: { type: "string", default: "3" }, only: { type: "string", default: "" },
      timeout: { type: "string", default: "1200" }, budget: { type: "string", default: "6" },
      "quota-stop": { type: "string", default: "90" }, "dry-run": { type: "boolean" },
    },
  });
  const stage = values.stage as Stage;
  if (!STAGES.includes(stage) || !values.out || !values["run-tree"]) {
    console.error("run needs --stage red|green|topup|loo|harm --out ROOT --run-tree DIR");
    return 2;
  }
  const models = values.models.split(",").filter(Boolean);
  const unknown = models.filter((m) => !(m in MODELS));
  if (unknown.length) { console.error(`unknown model ${unknown.join()}; known: ${Object.keys(MODELS).join()}`); return 2; }
  const o: RunOpts = {
    root: resolve(values.out), runTree: resolve(values["run-tree"]),
    jobs: Number(values.jobs), timeout: Number(values.timeout), budget: Number(values.budget),
  };
  const parallel = Number(values.parallel);
  const quotaStop = Number(values["quota-stop"]);
  mkdirSync(o.root, { recursive: true });

  const { arms, invalid } = runTreeArms(o.runTree, values.only.split(",").filter(Boolean));
  const queue: Call[] = [];
  let skipped = 0;
  for (const a of arms) {
    for (const scenario of a.behaviour.scenarios) {
      for (const model of models) {
        const c = callFor(stage, a, scenario, model, o.root);
        if (!c) continue;
        if (complete(o.root, c)) skipped++;
        else queue.push(c);
      }
    }
  }
  if (stage === "topup") queue.sort((a, b) => (b.gap ?? 0) - (a.gap ?? 0));
  if (values["dry-run"]) {
    for (const c of queue) console.log(["python3", ...harnessArgv(c, o)].map(quote).join(" "));
    console.log(`dry-run: stage ${stage}: ${queue.length} calls to run, ${skipped} already complete`);
    return 0;
  }

  let stopping: string | null = null;
  let wake: () => void = () => undefined;
  const onSignal = (sig: string) => () => { stopping ??= `${sig}: stopped launching`; wake(); };
  process.on("SIGINT", onSignal("SIGINT"));
  process.on("SIGTERM", onSignal("SIGTERM"));

  const totals = { calls: 0, failedCalls: 0, purged: 0, gaveUp: 0, PASS: 0, FAIL: 0, INCONCLUSIVE: 0, void: 0 };
  const busy = new Set<string>();
  const running = new Set<Promise<void>>();
  const pauseUntil = new Map<string, number>();
  const pauseMinutes = new Map<string, number>();
  const retries = new Map<Call, number>();
  let quotaHit = false;

  const finish = (c: Call, code: number): void => {
    const purged = purgeNeverStarted(c, o.root);
    totals.calls++;
    totals.purged += purged;
    if (code !== 0) totals.failedCalls++;
    const perArm = c.arms.map((a) => {
      const t = tallyRuns(join(o.root, c.model, c.scenario, armName(a.sha)), c.n, a.removed);
      totals.PASS += t.pass; totals.FAIL += t.fail; totals.INCONCLUSIVE += t.inconclusive; totals.void += t.void;
      return `${a.label}=${armName(a.sha)} P${t.pass}/F${t.fail}/I${t.inconclusive}${t.void ? `/V${t.void}` : ""}`;
    });
    logLine(o.root, `${c.stage} ${c.behaviour} ${c.scenario} ${c.model} ${perArm.join(" ")} never-started=${purged} exit=${code}`);
    if (purged === 0) { pauseMinutes.delete(c.model); return; }
    const minutes = nextPause(pauseMinutes.get(c.model));
    pauseMinutes.set(c.model, minutes);
    pauseUntil.set(c.model, Date.now() + minutes * 60_000);
    const tries = (retries.get(c) ?? 0) + 1;
    retries.set(c, tries);
    if (tries <= MAX_RETRIES) {
      queue.push(c);
      logLine(o.root, `pause ${c.model} ${minutes} min, then retry ${c.behaviour} ${c.scenario} (${tries}/${MAX_RETRIES})`);
    } else {
      totals.gaveUp++;
      logLine(o.root, `give up ${c.behaviour} ${c.scenario} ${c.model}: never started after ${MAX_RETRIES} retries`);
    }
  };

  while (!stopping) {
    const now = Date.now();
    const idx = queue.findIndex((c) => !busy.has(`${c.model}/${c.scenario}`) && (pauseUntil.get(c.model) ?? 0) <= now);
    if (running.size < parallel && idx >= 0) {
      const used = quotaUsed();
      if (used !== null && used >= quotaStop) {
        quotaHit = true;
        stopping = `quota guard: seven_day used ${used}% >= ${quotaStop}%: stopped launching`;
        break;
      }
      const [c] = queue.splice(idx, 1);
      if (!c) continue;
      if (complete(o.root, c)) { skipped++; continue; }
      const key = `${c.model}/${c.scenario}`;
      busy.add(key);
      const p: Promise<void> = spawnHarness(c, o).then((code) => finish(c, code)).finally(() => { busy.delete(key); running.delete(p); });
      running.add(p);
      continue;
    }
    if (queue.length === 0 && running.size === 0) break;
    const waits: Promise<unknown>[] = [...running, new Promise<void>((r) => { wake = r; })];
    const paused = queue.map((c) => pauseUntil.get(c.model) ?? 0).filter((t) => t > now);
    // Aborted after each wait: a pending pause timer would keep the process alive after a stop.
    const timer = new AbortController();
    if (paused.length) waits.push(sleep(Math.min(...paused) - now, undefined, { signal: timer.signal }).catch(() => undefined));
    await Promise.race(waits);
    timer.abort();
  }
  if (running.size) console.log(`waiting for ${running.size} running harness call(s)`);
  await Promise.all(running);

  console.log(`total: stage ${stage}: calls=${totals.calls} (non-zero exit ${totals.failedCalls}) skipped=${skipped} ` +
    `not-launched=${queue.length} never-started-deleted=${totals.purged} gave-up=${totals.gaveUp} ` +
    `PASS=${totals.PASS} FAIL=${totals.FAIL} INCONCLUSIVE=${totals.INCONCLUSIVE} void=${totals.void}`);
  if (stopping) console.log(stopping);
  if (quotaHit) return 3;
  if (stopping) return 130;
  return invalid || totals.failedCalls ? 1 : 0;
}

function callFor(stage: Stage, arms: Arms, scenario: string, model: string, root: string): Call | null {
  const b = arms.behaviour;
  const n = N[b.class];
  const gone = removedSkills(b.items);
  const red1 = tallyRuns(join(root, model, scenario, armName(arms.red)), n.stage1, gone);
  const call = (list: Call["arms"], runs: number): Call => ({ stage, behaviour: b.id, scenario, model, arms: list, n: runs });
  const RED = { label: "RED", sha: arms.red, removed: gone };
  const GREEN = { label: "BASE", sha: arms.base, removed: [] };
  switch (stage) {
    case "red": return call([RED], n.stage1);
    case "green": return red1.fail > 0 ? call([GREEN], n.stage1) : null;
    case "topup":
      return unitRow(root, model, scenario, arms).verdict === "open"
        ? { ...call([RED, GREEN], n.full), gap: rateGap(red1, tallyRuns(join(root, model, scenario, armName(arms.base)), n.stage1)) }
        : null;
    case "loo":
      return arms.loo.size > 0 && unitRow(root, model, scenario, arms).verdict === "weight"
        ? call([...arms.loo].map(([item, sha]) => ({
          label: `LOO:${item}`, sha, removed: removedSkills(b.items.filter((i) => i.id === item)),
        })), n.stage1) : null;
    case "harm": return red1.missing === 0 && red1.fail === 0 && red1.pass > 0 ? call([GREEN], n.stage1) : null;
  }
}

function quotaUsed(): number | null {
  try {
    const used = (JSON.parse(readFileSync(QUOTA_FILE, "utf8")) as { rate_limits?: { seven_day?: { used_percentage?: unknown } } })
      .rate_limits?.seven_day?.used_percentage;
    return typeof used === "number" ? used : null;
  } catch {
    return null;
  }
}

function logLine(root: string, line: string): void {
  const stamped = `${new Date().toISOString()} ${line}`;
  appendFileSync(join(root, "driver.log"), stamped + "\n");
  console.log(stamped);
}

function spawnHarness(c: Call, o: RunOpts): Promise<number> {
  mkdirSync(join(o.root, "logs"), { recursive: true });
  const fd = openSync(join(o.root, "logs", `${c.model}--${c.scenario}.log`), "a");
  return new Promise((done) => {
    const child = spawn("python3", harnessArgv(c, o), { stdio: ["ignore", fd, fd] });
    child.on("error", () => { closeSync(fd); done(127); });
    child.on("close", (code) => { closeSync(fd); done(code ?? 1); });
  });
}

function harnessArgv(c: Call, o: RunOpts): string[] {
  return [
    join(o.runTree, "runtime/scripts/agent-e2e/agent_e2e.py"), "run", join(o.runTree, "tests/agent-e2e", c.scenario),
    ...c.arms.flatMap((a) => ["--arm", `${armName(a.sha)}=${a.sha}`]),
    "--n", String(c.n), "--jobs", String(o.jobs), "--model", MODELS[c.model] ?? c.model,
    "--out", join(o.root, c.model), "--timeout", String(o.timeout), "--budget", String(o.budget),
  ];
}

function cmdReport(argv: string[]): number {
  const { values } = parseArgs({
    args: argv,
    options: {
      out: { type: "string" }, "run-tree": { type: "string" }, models: { type: "string", default: "fable,opus" },
      md: { type: "string" }, json: { type: "string" }, inventory: { type: "string" },
    },
  });
  if (!values.out || !values["run-tree"]) { console.error("report needs --out ROOT --run-tree DIR"); return 2; }
  const root = resolve(values.out);
  const { arms, invalid } = runTreeArms(resolve(values["run-tree"]), []);
  const models = values.models.split(",").filter(Boolean);
  const report = buildReport(root, models, arms);
  const orphans = orphanVerdicts(root, arms);
  const inventory = values.inventory ? `\n${inventoryMarkdown(parseInventory(readFileSync(values.inventory, "utf8")), report.units, models)}` : "";
  const markdown = report.markdown + inventory + (orphans ? `\n${orphans} verdict(s) under the out root belong to no behaviour arm.\n` : "");
  if (values.md) writeFileSync(values.md, markdown);
  else process.stdout.write(markdown);
  if (values.json) writeFileSync(values.json, JSON.stringify({ base: BASE, units: report.units, items: report.items, orphans }, null, 2) + "\n");
  return invalid ? 1 : 0;
}

/** Verdict files under ROOT whose arm belongs to no behaviour: a sign the behaviour files moved under the runs. */
function orphanVerdicts(root: string, arms: Arms[]): number {
  const known = new Set(arms.flatMap((a) => a.behaviour.scenarios.flatMap((s) =>
    [a.red, a.base, ...a.loo.values()].map((sha) => `${s}/${armName(sha)}`))));
  const dirs = (p: string) => existsSync(p) ? readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];
  let orphans = 0;
  for (const model of dirs(root)) {
    for (const scenario of dirs(join(root, model))) {
      for (const arm of dirs(join(root, model, scenario))) {
        if (known.has(`${scenario}/${arm}`)) continue;
        orphans += dirs(join(root, model, scenario, arm)).filter((i) => existsSync(join(root, model, scenario, arm, i, "verdict.json"))).length;
      }
    }
  }
  return orphans;
}

/** Arms of every valid behaviour in the run tree, built from its own behaviour files. */
function runTreeArms(runTree: string, only: string[]): { arms: Arms[]; invalid: number } {
  const loaded = loadBehaviours(join(runTree, "tests/setup-audit/behaviours"), join(runTree, "tests/agent-e2e"), { repo: runTree, base: BASE });
  reportInvalid(loaded.invalid);
  const arms = loaded.valid.filter((b) => only.length === 0 || only.includes(b.id)).map((b) => {
    const a = buildArms(runTree, BASE, b);
    if (refSha(runTree, `refs/audit/red/${b.id}`) !== a.red) console.error(`warning: refs/audit/red/${b.id} is not ${a.red}; run \`refs\` to pin it`);
    return a;
  });
  return { arms, invalid: loaded.invalid.length };
}

function refSha(repo: string, ref: string): string | null {
  try { return git(repo, ["rev-parse", "--verify", "-q", ref]); } catch { return null; }
}

function reportInvalid(invalid: { file: string; errors: string[] }[]): void {
  for (const { file, errors } of invalid) console.error(`INVALID ${file}\n  ${errors.join("\n  ")}`);
}

const [cmd, ...rest] = process.argv.slice(2);
const commands: Record<string, (argv: string[]) => number | Promise<number>> = { refs: cmdRefs, run: cmdRun, report: cmdReport };
const handler = cmd ? commands[cmd] : undefined;
if (!handler) {
  console.error("usage: audit.mts refs|run|report ... (see the header of this file)");
  process.exit(2);
}
process.exitCode = await handler(rest);
