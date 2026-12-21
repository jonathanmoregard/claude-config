// What a campaign may be: the policy in config.json and the bounds it puts on a request.
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import * as z from "zod";

import { loadConfig } from "../lib/config.mts";
import { brokerRoots, type Canonical, canonical, isInside, resolveNearest } from "../lib/paths.mts";

export const TAG = "[agent-e2e-broker]";

const positive = z.int().positive();
const absolute = z.string().refine(isAbsolute, "must be an absolute path");
const repoRelative = z.string().min(1).refine((p) => !isAbsolute(p) && !p.split("/").includes(".."), "must be a repo-relative path");

function policySchema(protocol: string) {
  return z.strictObject({
    version: z.literal(1),
    remoteUrl: z.string().regex(new RegExp(`^${protocol}://[A-Za-z0-9._@:/-]+$`), `must be a plain ${protocol}:// URL`),
    stateDir: absolute,
    harness: repoRelative,
    scenarioRoot: repoRelative,
    claudeExecutable: absolute,
    path: z.array(absolute.refine((p) => !p.includes(":"), "must not contain ':'")).min(1),
    models: z.array(z.string().regex(/^[a-z0-9.-]{1,64}$/, "must be a model alias")).min(1),
    maxSamples: positive,
    maxJobs: positive,
    maxBudgetUsd: z.number().positive(),
    maxTimeoutSec: positive,
    maxCallSec: positive,
    outputLimitChars: positive,
    readOnlyPaths: z.array(z.string()),
    // Optional, so config.json need not name them: a broker still running older
    // code re-reads that file on every call and refuses keys it does not know.
    maxCampaigns: positive.default(3),
    maxQueueSec: positive.default(1800),
  });
}

export type Policy = Omit<z.output<ReturnType<typeof policySchema>>, "readOnlyPaths"> & {
  readOnlyPaths: Canonical[];
  mirror: string;
  /** Serialises git work on the shared mirror, and pruning, during setup. */
  lock: string;
  /** One per running campaign. Slot 0 is the pre-slot broker's single campaign lock, so
   * a broker still running that code occupies a slot instead of standing outside the cap. */
  slots: string[];
  campaigns: string;
};

const lexists = (p: string): boolean => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** config.json's policy, re-read on every call. HOME is the passwd home the path roots hang off. */
export function loadPolicy(file: string, home: string, protocol: string): Policy {
  const raw = loadConfig(z.object({ agentE2eBroker: policySchema(protocol) }), file).agentE2eBroker;
  const stateDir = resolveNearest(raw.stateDir);
  if (brokerRoots(home).some((r) => r === stateDir || isInside(r, stateDir))) {
    throw new Error("policy stateDir must lie outside ~/Repos and ~/worktrees");
  }
  return {
    ...raw,
    stateDir,
    mirror: join(stateDir, "mirror.git"),
    lock: join(stateDir, "mirror.lock"),
    slots: [join(stateDir, "lock"), ...Array.from({ length: raw.maxCampaigns - 1 }, (_, i) => join(stateDir, `slot-${i + 1}`))],
    campaigns: join(stateDir, "campaigns"),
    readOnlyPaths: raw.readOnlyPaths.filter(lexists).map((p) => canonical(p, home)),
  };
}

export const RunArgs = z.strictObject({
  scenario: z.string().describe("Directory name under tests/agent-e2e."),
  old_ref: z.string().describe("Baseline config, e.g. origin/master."),
  new_ref: z.string().describe("Candidate config, e.g. origin/feat/x."),
  model: z.string().describe("Model alias for the agent under test."),
  n: z.int().optional().describe("Samples per arm (default 1)."),
  jobs: z.int().optional().describe("Parallel runs (default 1)."),
  budget_usd: z.number().optional().describe("Per-run --max-budget-usd cap."),
  timeout_sec: z.int().optional().describe("Per-run timeout in seconds."),
});
export type RunArgs = z.output<typeof RunArgs>;

export const SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^origin\/[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const isRef = (r: string): boolean =>
  SHA.test(r) || (BRANCH.test(r) && !r.includes("..") && !r.includes("//") && ![".", "/", ".lock"].some((end) => r.endsWith(end)));

export interface Request {
  scenario: string;
  old_ref: string;
  new_ref: string;
  model: string;
  n: number;
  jobs: number;
  budget: number;
  timeout: number;
  /** The unit's RuntimeMaxSec: the worst-case wall time plus the harness's own slack. */
  callTimeout: number;
}

/** ARGS within the policy's bounds, or an error naming the field that is not. */
export function boundRequest(args: RunArgs, p: Policy): Request {
  const upTo = (key: string, max: number) => z.int().min(1).max(max, `${key} must be an integer between 1 and ${max}`);
  const ref = (key: string) => z.string().refine(isRef, `${key} must be origin/<branch> or a full 40-hex commit`);
  const parsed = z.object({
    scenario: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "scenario must be a tests/agent-e2e directory name ([a-z0-9-])"),
    old_ref: ref("old_ref"),
    new_ref: ref("new_ref"),
    model: z.enum(p.models as [string, ...string[]], `model must be one of: ${p.models.join(", ")}`),
    n: upTo("n", p.maxSamples).default(1),
    jobs: upTo("jobs", p.maxJobs).default(1),
    budget_usd: z.number().positive().max(p.maxBudgetUsd, `budget_usd must be in (0, ${p.maxBudgetUsd}]`).default(p.maxBudgetUsd),
    timeout_sec: upTo("timeout_sec", p.maxTimeoutSec).default(p.maxTimeoutSec),
  }).safeParse(args);
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  const { n, jobs, timeout_sec: timeout, budget_usd: budget, ...rest } = parsed.data;
  const worst = Math.ceil((2 * n) / jobs) * timeout;
  if (worst > p.maxCallSec) {
    throw new Error(`worst-case wall time ${worst}s (2 arms x n=${n} / jobs=${jobs} x ${timeout}s) exceeds ${p.maxCallSec}s; lower n or timeout_sec`);
  }
  return { ...rest, n, jobs, budget, timeout, callTimeout: worst + 120 };
}

const TOOLS = ["git", "tar", "flock", "secret-redact", "setpriv", "bash", "env", "stat", "systemd-run", "systemctl", "python3"] as const;
export type Tools = Record<(typeof TOOLS)[number], string>;

function executable(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Every program a campaign runs, found on the policy path only: an absent one refuses the run. */
export function findTools(path: readonly string[]): Tools {
  const found = Object.fromEntries(TOOLS.map((t) => [t, path.map((d) => join(d, t)).find(executable)]));
  const missing = TOOLS.filter((t) => !found[t]);
  if (missing.length) throw new Error(`BROKEN safety boundary: not on the policy path: ${missing.join(", ")}`);
  return found as Tools;
}

/** Where a campaign runs: the policy, its programs, and the owner's home and login. */
export interface Host {
  policy: Policy;
  tools: Tools;
  home: string;
  user: string;
}

/** Built from scratch: no caller tokens, agent sockets or API keys reach the run.
 * `claude -p` authenticates with the subscription credentials file. */
export function runEnv(h: Host): Record<string, string> {
  return { HOME: h.home, USER: h.user, LOGNAME: h.user, PATH: h.policy.path.join(":"), LANG: "C.UTF-8" };
}

export function managerEnv(h: Host): Record<string, string> {
  return { ...runEnv(h), XDG_RUNTIME_DIR: `/run/user/${process.getuid!()}` };
}
