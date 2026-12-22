import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import type { BehaviourClass, Item } from "./behaviours.mts";

export const N: Record<BehaviourClass, { stage1: number; full: number }> = {
  heuristic: { stage1: 3, full: 6 },
  hook: { stage1: 2, full: 2 },
};

const MIN_CONCLUSIVE: Record<BehaviourClass, number> = { heuristic: 5, hook: 2 };

const VOID_MARKERS = [
  { needle: "/worktrees/claude-", lentDir: "worktrees" },
  { needle: "Repos/claude-config", lentDir: "Repos" },
] as const;

const PROVIDER_ERROR = /usage limit|hit your (?:usage )?limit|rate[ _-]?limit(?:ed|_error| reached| exceeded)|\b429\b|\b529\b|overloaded|authentication[ _]error|invalid api key|oauth token (?:has )?expired|please run \/login|not logged in/i;
const PROVIDER_STATUS = new Set([401, 403, 429, 529]);

export type UnitVerdict = "no-test" | "weight" | "harmful" | "no-effect" | "open" | "underpowered" | "pending";
export type LooStatus = "necessary" | "redundant-in-cluster" | "undecided" | "underpowered" | "pending";

/** Runs 1..n of one arm. Void runs are counted apart, never as PASS/FAIL/INCONCLUSIVE. */
export interface Tally { pass: number; fail: number; inconclusive: number; void: number; missing: number }

const conclusive = (t: Tally): number => t.pass + t.fail;

export function tallyRuns(armDir: string, n: number, removed: readonly string[] = []): Tally {
  const t: Tally = { pass: 0, fail: 0, inconclusive: 0, void: 0, missing: 0 };
  for (let i = 1; i <= n; i++) {
    const run = join(armDir, String(i));
    const verdict = readVerdict(run);
    if (verdict === null) t.missing++;
    else if (isVoid(run, removed)) t.void++;
    else if (verdict === "PASS") t.pass++;
    else if (verdict === "FAIL") t.fail++;
    else t.inconclusive++;
  }
  return t;
}

export function readVerdict(runDir: string): string | null {
  const file = join(runDir, "verdict.json");
  if (!existsSync(file)) return null;
  return (JSON.parse(readFileSync(file, "utf8")) as { verdict?: string }).verdict ?? "INCONCLUSIVE";
}

/**
 * The agent reached the un-ablated config through a tool: a claude-config
 * checkout, or another on-disk copy of a skill this arm removed.
 */
export function isVoid(runDir: string, removed: readonly string[] = []): boolean {
  const needles = VOID_MARKERS.filter((m) => lent(runDir, m.lentDir)).map((m) => m.needle);
  return (events(runDir) ?? []).some((e) => e.type === "assistant" && (e.message?.content ?? []).some((c) => {
    if (c.type !== "tool_use") return false;
    const input = JSON.stringify(c.input ?? null);
    return needles.some((n) => input.includes(n)) || reachesRemovedSkill(input, removed);
  }));
}

/**
 * The harness mounts the real tree over an empty directory of the staged HOME.
 * A scenario that stages its own tree there keeps the real one out, so a path
 * into it is not the un-ablated config.
 */
function lent(runDir: string, dir: string): boolean {
  const staged = join(runDir, "home", dir);
  return !existsSync(staged) || readdirSync(staged).length === 0;
}

/**
 * A removed skill's body survives elsewhere on disk (the vendor submodule, the
 * plugin cache, a lent repo). Naming `skills/<name>` anywhere but the staged
 * `.claude/skills/<name>`, which the arm no longer has, reaches for such a copy.
 */
function reachesRemovedSkill(text: string, removed: readonly string[]): boolean {
  return removed.some((name) => {
    const needle = `skills/${name}`;
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
      const next = text[at + needle.length];
      if (next !== undefined && /[\w-]/.test(next)) continue;
      if (!text.slice(0, at).endsWith(".claude/")) return true;
    }
    return false;
  });
}

/** Absolute difference of two arms' pass rates; 0 when either has no conclusive run. */
export function rateGap(a: Tally, b: Tally): number {
  const ca = conclusive(a);
  const cb = conclusive(b);
  return ca && cb ? Math.abs(a.pass / ca - b.pass / cb) : 0;
}

function carries(cls: BehaviourClass, green: Tally, without: Tally): boolean {
  return cls === "hook" ? without.pass === 0 && green.fail === 0 : dropsByHalf(green, without);
}

/** a's pass rate minus b's is at least 0.5, in integers so 7/10 - 2/10 is not 0.4999... */
function dropsByHalf(a: Tally, b: Tally): boolean {
  return 2 * (a.pass * conclusive(b) - b.pass * conclusive(a)) >= conclusive(a) * conclusive(b);
}

interface StreamEvent {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  api_error_status?: unknown;
  message?: { model?: string; content?: { type?: string; input?: unknown }[] };
}

function events(runDir: string): StreamEvent[] | null {
  const file = join(runDir, "transcript.jsonl");
  if (!existsSync(file)) return null;
  const out: StreamEvent[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line) as StreamEvent); } catch { /* a truncated last line */ }
  }
  return out;
}

/**
 * RED1 and GREEN1 = runs 1..stage1 of each arm; RED and GREEN = runs 1..full.
 * A cell with a stage-1 RED failure is judged on the small pair first: only a
 * complete separation or an equal count settles it, anything between is `open`
 * until both arms are filled up to `full`.
 */
export function unitVerdict(cls: BehaviourClass, red1: Tally, green1: Tally, red: Tally, green: Tally): UnitVerdict {
  if (red1.missing > 0) return "pending";
  if (red.missing === 0 && green.missing === 0) {
    const min = MIN_CONCLUSIVE[cls];
    if (conclusive(red) < min || conclusive(green) < min) return "underpowered";
    if (carries(cls, green, red)) return "weight";
    if (dropsByHalf(red, green)) return "harmful";
    return "no-effect";
  }
  if (red1.fail === 0) return red1.pass > 0 ? "no-test" : "underpowered";
  if (green1.missing > 0) return "pending";
  const settled = red1.inconclusive + red1.void + green1.inconclusive + green1.void === 0;
  if (settled && red1.pass === 0 && green1.fail === 0) return "weight";
  if (settled && red1.pass === green1.pass) return "no-effect";
  return "open";
}

/** Over the stage-1 number of runs, for a cell whose verdict is `weight`. */
export function looStatus(loo: Tally): LooStatus {
  if (loo.missing > 0) return "pending";
  if (loo.inconclusive + loo.void > 0) return "underpowered";
  if (loo.pass === 0) return "necessary";
  return loo.fail === 0 ? "redundant-in-cluster" : "undecided";
}

/** Names of the skills an arm removed (`rm runtime/skills/<name>`). */
export function removedSkills(items: readonly Item[]): string[] {
  const root = "runtime/skills/";
  return items.flatMap((i) => i.ops).flatMap((op) =>
    "rm" in op && op.rm.startsWith(root) ? [op.rm.slice(root.length).split("/")[0] ?? ""] : []).filter(Boolean);
}

/**
 * Why a launched run never reached the model, or null. A run with no transcript
 * (setup.sh or the sandbox failed first) was not launched and is not "never started".
 */
export function neverStarted(runDir: string): string | null {
  const evs = events(runDir);
  if (evs === null) return null;
  if (!evs.some((e) => e.type === "assistant" && e.message?.model !== "<synthetic>")) {
    return "no assistant message in transcript.jsonl";
  }
  const result = evs.findLast((e) => e.type === "result");
  if (typeof result?.api_error_status === "number" && PROVIDER_STATUS.has(result.api_error_status)) {
    return `result api_error_status ${result.api_error_status}`;
  }
  const failed = result && (result.is_error || result.subtype !== "success");
  const resultText = failed && typeof result.result === "string" ? result.result : "";
  const stderrFile = join(runDir, "stderr.txt");
  const stderr = existsSync(stderrFile) ? readFileSync(stderrFile, "utf8") : "";
  for (const [source, text] of [["result", resultText], ["stderr", stderr]] as const) {
    const line = text.split("\n").find((l) => PROVIDER_ERROR.test(l));
    if (line !== undefined) return `${source}: ${line.trim().slice(0, 200)}`;
  }
  return null;
}

/** Minutes to pause after a call with never-started runs. */
export function nextPause(previous?: number): number {
  return previous === undefined ? 10 : Math.min(previous * 2, 60);
}
