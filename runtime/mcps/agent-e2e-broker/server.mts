// Structured agent-config e2e broker over stdio MCP.
//
// A sandboxed agent session cannot run the real headless agent that
// scripts/agent-e2e/agent_e2e.py drives (no network). This server runs outside
// the sandbox and exposes one `run` tool: an old/new campaign of one scenario,
// nothing else.
//
// - The harness is origin/master's, checked out fresh per campaign from the
//   broker's own mirror of the canonical remote; neither a candidate ref nor any
//   local checkout replaces it, and git never runs in a local checkout.
// - Both arms are refs on origin (origin/<branch> or a commit reachable from
//   one), resolved to full SHAs before the run: only pushed, reviewable config is
//   ever staged.
// - The scenario comes from the new ref's tests/agent-e2e tree, by name.
// - Model, sample count, parallelism, per-run budget, per-run timeout and the
//   whole call's worst-case wall time are bounded by config.json.
// - At most maxCampaigns campaigns at once, each holding a slot lock until its
//   unit stops. Git work on the shared mirror is serialised by a separate lock
//   held only during setup. One maxQueueSec deadline bounds both waits.
// - No caller-chosen paths, commands or environment.
import { accessSync, closeSync, constants, mkdtempSync, openSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";

import { text } from "../lib/result.mts";
import { run } from "../lib/run.mts";
import { serve } from "../lib/serve.mts";
import { checkCancel, checkoutHarness, extractScenarios, privateDir, requireFile, resolve, type Setup, updateMirror } from "./mirror.mts";
import { boundRequest, findTools, type Host, loadPolicy, type Request, RunArgs, TAG } from "./policy.mts";
import { prune, readBeneath, ScanError, scrubAfterUnit, scrubSection, scrubSettled, secretRedact } from "./scrub.mts";
import { supervise, supervisedArgv } from "./unit.mts";

const SLOT_POLL_MS = 2000;
// Worst case of setup's own timeouts, in order: mirror init 60, fetch 300, three
// refs at up to 2 x 60 each, three scenario cat-files at 60, archive 120 and its
// tar 120, harness cat-file 60, clone 120 and checkout 120. Pruning is assumed
// small. The client timeout in mcp-servers.json must cover maxQueueSec + this +
// the longest run.
export const SETUP_BOUND_SEC = 60 + 300 + 3 * 2 * 60 + 3 * 60 + 120 + 120 + 60 + 120 + 120;

export interface Deps {
  /** config.json, re-read on every call. */
  config: string;
  /** The passwd home: the HOME of runs, and the root of ~/Repos and ~/worktrees. */
  home: string;
  user: string;
  /** The only protocol remoteUrl may use. */
  protocol: string;
}

function defaults(): Deps {
  const me = userInfo();
  return { config: fileURLToPath(new URL("./config.json", import.meta.url)), home: me.homedir, user: me.username, protocol: "https" };
}

/**
 * Polls PATHS until one locks, the call is cancelled, or DEADLINE passes; returns the
 * locked fd. flock(1) locks the open file the broker passes it as fd 3, so the lock
 * stays with every process that fd is handed to. Polling is not first come, first served.
 */
async function acquire(h: Host, paths: string[], deadline: number, signal: AbortSignal, what: string, busy: string): Promise<number> {
  for (;;) {
    for (const path of paths) {
      const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
      const r = await run(h.tools.flock, ["--nonblock", "--exclusive", "--conflict-exit-code", "75", "3"], { fds: [fd] }).catch((e: unknown) => {
        closeSync(fd);
        throw new Error(`could not lock ${path}: ${(e as Error).message}`);
      });
      if (r.exitCode === 0) return fd;
      closeSync(fd);
      if (r.exitCode !== 75) throw new Error(`could not lock ${path}: ${r.stderr.trim() || `flock exited ${r.exitCode ?? r.signal}`}`);
    }
    if (signal.aborted) throw new Error(`cancelled while waiting for ${what}`);
    if (Date.now() >= deadline) throw new Error(busy);
    await sleep(SLOT_POLL_MS);
  }
}

// final.txt is scanned as the text it is, before JSON.stringify turns its line
// breaks into `\n`: that glues a token to a letter and hides it from boundary-anchored rules.
export async function report(h: Host, out: string, req: Request): Promise<string> {
  const lines: string[] = [];
  for (const arm of ["new", "old"]) {
    for (let i = 1; i <= req.n; i++) {
      const dir = `runs/${req.scenario}/${arm}/${i}`;
      let v: Record<string, unknown>;
      try {
        v = JSON.parse(readBeneath(out, `${dir}/verdict.json`, { tail: false })) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!v || typeof v !== "object") continue;
      const final = (await secretRedact(h, readBeneath(out, `${dir}/final.txt`, { limit: 4096, tail: false }).trim())).slice(0, 600);
      lines.push(`- ${v.arm}#${v.run} ${v.verdict} ($${v.cost_usd}, ${v.seconds}s): ${v.why ?? ""}\n` +
        `  run dir: ${join(out, dir)}\n  final.txt: ${JSON.stringify(final)}`);
    }
  }
  return lines.join("\n");
}

const stamp = (): string => new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

async function campaign(deps: Deps, args: RunArgs, signal: AbortSignal): Promise<string> {
  const policy = loadPolicy(deps.config, deps.home, deps.protocol);
  const req = boundRequest(args, policy);
  const exe = policy.claudeExecutable;
  try {
    accessSync(exe, constants.X_OK);
  } catch {
    throw new Error(`BROKEN safety boundary: claude is not executable: ${exe}`);
  }
  const h: Host = { policy, tools: findTools(policy.path), home: deps.home, user: deps.user };
  privateDir(policy.stateDir);
  // One deadline bounds every wait before the run: slot, then mirror lock.
  const deadline = Date.now() + policy.maxQueueSec * 1000;
  const slot = await acquire(h, policy.slots, deadline, signal, "a campaign slot",
    `all ${policy.slots.length} agent-e2e campaign slots stayed busy for ${policy.maxQueueSec}s; try again later`);
  let dir: string | undefined;
  try {
    let shas: { master: string; old: string; new: string };
    let argv: string[];
    let swept: string;
    try {
      const lockFd = await acquire(h, [policy.lock], deadline, signal, "the mirror lock",
        `the agent-e2e mirror lock stayed busy past the ${policy.maxQueueSec}s queue limit; try again later`);
      const s: Setup = { ...h, lockFd, signal };
      try {
        await updateMirror(s);
        shas = { master: await resolve(s, "origin/master"), old: await resolve(s, req.old_ref), new: await resolve(s, req.new_ref) };
        const scenario = `${policy.scenarioRoot}/${req.scenario}`;
        for (const name of ["prompt.md", "setup.sh", "check.sh"]) {
          await requireFile(s, shas.new, `${scenario}/${name}`, `${req.new_ref} has no ${scenario}/${name}`);
        }
        checkCancel(s);
        prune(privateDir(policy.campaigns));
        dir = mkdtempSync(join(policy.campaigns, `${stamp()}-${req.scenario}-${shas.new.slice(0, 8)}-`));
        privateDir(join(dir, "out"));
        for (const log of ["harness.out", "harness.err"]) {
          closeSync(openSync(join(dir, log), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
        }
        await extractScenarios(s, shas.new, dir);
        const harness = await checkoutHarness(s, shas.master, dir);
        checkCancel(s);
        argv = supervisedArgv(h, [h.tools.python3, "-I", harness, "run", join(dir, "scenarios", scenario),
          "--arm", `old=${shas.old}`, "--arm", `new=${shas.new}`, "--n", String(req.n), "--jobs", String(req.jobs),
          "--model", req.model, "--budget", String(req.budget), "--timeout", String(req.timeout),
          "--out", join(dir, "out/runs"), "--claude", exe], dir, req.callTimeout);
      } finally {
        closeSync(lockFd);
      }
      // Outside the mirror lock: no other campaign's setup waits on it.
      swept = await scrubSettled(h, policy.campaigns);
    } catch (e) {
      // Nothing ran yet: the whole campaign dir goes.
      if (dir) rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    let exit = "";
    let client = "";
    let scrubbed = "";
    let logs = ["", ""];
    try {
      ({ exit, stderr: client } = await supervise(h, argv, slot, req.callTimeout + 60, signal));
      logs = ["harness.out", "harness.err"].map((name) => readBeneath(dir!, name));
    } finally {
      scrubbed = await scrubAfterUnit(h, dir);
      rmSync(join(dir, "harness"), { recursive: true, force: true });
    }
    const out = join(dir, "out");
    const stderr = [logs[1]!.trimEnd(), client.trim()].filter(Boolean).join("\n");
    // First, so a response cut at outputLimitChars still carries it.
    const scrubs = scrubSection(scrubbed, swept);
    let perRun: string;
    try {
      perRun = await report(h, out, req);
    } catch (e) {
      if (e instanceof ScanError) return `${TAG} response withheld: the secret scan failed (${e.message}); runs: ${out}`;
      throw e;
    }
    const body = [
      `agent-e2e campaign \`${req.scenario}\` model=${req.model} n=${req.n} jobs=${req.jobs} budget=$${req.budget} timeout=${req.timeout}s`,
      ...(scrubs ? [scrubs] : []),
      `harness = origin/master = ${shas.master}`, `old = ${req.old_ref} = ${shas.old}`, `new = ${req.new_ref} = ${shas.new}`,
      `output: ${out}`, "", logs[0]!.trimEnd(), "--- per run ---", perRun,
      ...(stderr.trim() ? ["--- stderr ---", stderr.trimEnd().slice(-4000)] : []),
      `--- harness exit ${exit} ---`,
    ].join("\n");
    let clean: string;
    try {
      clean = await secretRedact(h, body);
    } catch (e) {
      // Fail closed: no unscanned text leaves.
      if (e instanceof ScanError) return `${TAG} response withheld: the secret scan failed (${e.message}); runs: ${out}`;
      throw e;
    }
    const limit = policy.outputLimitChars;
    return clean.length <= limit ? clean : `${clean.slice(0, limit)}\n${TAG} output truncated; see ${out}`;
  } finally {
    closeSync(slot);
  }
}

export function createServer(deps: Deps = defaults()): McpServer {
  const server = new McpServer({ name: "agent-e2e-broker", version: "2.0.0" });
  server.registerTool(
    "run",
    {
      description:
        "Runs one agent-config e2e scenario (tests/agent-e2e/<scenario> from new_ref) " +
        "through scripts/agent-e2e/agent_e2e.py with a real headless Claude agent, arm " +
        "old=old_ref vs arm new=new_ref, outside the caller's sandbox. Refs must be on origin " +
        "(origin/<branch> or a pushed 40-hex commit). Up to maxCampaigns campaigns run at " +
        "once; when every slot is busy the call waits for one to free (up to maxQueueSec, " +
        "not strictly first-come-first-served), then blocks until the run is done (about an hour at " +
        "most after setup). Returns the harness summary table, every run's " +
        "verdict and final.txt, and the output directory holding transcripts. Every PASS, " +
        "FAIL and INCONCLUSIVE is reported; nothing is retried.",
      inputSchema: RunArgs,
    },
    async (args, ctx) => text(await campaign(deps, args, ctx.mcpReq.signal)),
  );
  return server;
}

if (import.meta.main) serve(() => createServer());
