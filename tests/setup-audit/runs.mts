import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { BehaviourClass } from "./behaviours.mts";

export const N: Record<BehaviourClass, { stage1: number; full: number }> = {
  heuristic: { stage1: 3, full: 10 },
  hook: { stage1: 2, full: 2 },
};

const MIN_CONCLUSIVE: Record<BehaviourClass, number> = { heuristic: 7, hook: 2 };

export type UnitVerdict = "no-test" | "weight" | "harmful" | "no-effect" | "underpowered" | "pending";
export type LooStatus = "necessary" | "redundant-in-cluster" | "underpowered" | "pending";

/** Runs 1..n of one arm. Void runs are counted apart, never as PASS/FAIL/INCONCLUSIVE. */
export interface Tally { pass: number; fail: number; inconclusive: number; void: number; missing: number }

const VOID_MARKERS = ["/worktrees/claude-", "Repos/claude-config"];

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

/** The agent read a claude-config checkout (the un-ablated config) through a tool. */
export function isVoid(runDir: string): boolean {
  return (events(runDir) ?? []).some((e) => e.type === "assistant" && (e.message?.content ?? []).some((c) =>
    c.type === "tool_use" && VOID_MARKERS.some((m) => JSON.stringify(c.input ?? null).includes(m))));
}

const PROVIDER_ERROR = /usage limit|hit your (?:usage )?limit|rate[ _-]?limit(?:ed|_error| reached| exceeded)|\b429\b|\b529\b|overloaded|authentication[ _]error|invalid api key|oauth token (?:has )?expired|please run \/login|not logged in/i;
const PROVIDER_STATUS = new Set([401, 403, 429, 529]);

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

export function readVerdict(runDir: string): string | null {
  const file = join(runDir, "verdict.json");
  if (!existsSync(file)) return null;
  return (JSON.parse(readFileSync(file, "utf8")) as { verdict?: string }).verdict ?? "INCONCLUSIVE";
}

export function tallyRuns(armDir: string, n: number): Tally {
  const t: Tally = { pass: 0, fail: 0, inconclusive: 0, void: 0, missing: 0 };
  for (let i = 1; i <= n; i++) {
    const run = join(armDir, String(i));
    const verdict = readVerdict(run);
    if (verdict === null) t.missing++;
    else if (isVoid(run)) t.void++;
    else if (verdict === "PASS") t.pass++;
    else if (verdict === "FAIL") t.fail++;
    else t.inconclusive++;
  }
  return t;
}

const conclusive = (t: Tally): number => t.pass + t.fail;

/** a's pass rate minus b's is at least 0.5, in integers so 7/10 - 2/10 is not 0.4999... */
function dropsByHalf(a: Tally, b: Tally): boolean {
  return 2 * (a.pass * conclusive(b) - b.pass * conclusive(a)) >= conclusive(a) * conclusive(b);
}

function carries(cls: BehaviourClass, green: Tally, without: Tally): boolean {
  return cls === "hook" ? without.pass === 0 && green.fail === 0 : dropsByHalf(green, without);
}

/** RED1 = RED runs 1..stage1; RED and GREEN = runs 1..full. */
export function unitVerdict(cls: BehaviourClass, red1: Tally, red: Tally, green: Tally): UnitVerdict {
  if (red1.missing > 0) return "pending";
  if (red.missing === 0 && green.missing === 0) {
    const min = MIN_CONCLUSIVE[cls];
    if (conclusive(red) < min || conclusive(green) < min) return "underpowered";
    if (carries(cls, green, red)) return "weight";
    if (dropsByHalf(red, green)) return "harmful";
    return "no-effect";
  }
  if (red1.fail > 0) return "pending";
  return red1.pass > 0 ? "no-test" : "underpowered";
}

export function looStatus(cls: BehaviourClass, green: Tally, loo: Tally): LooStatus {
  if (loo.missing > 0) return "pending";
  const min = MIN_CONCLUSIVE[cls];
  if (conclusive(loo) < min || conclusive(green) < min) return "underpowered";
  return carries(cls, green, loo) ? "necessary" : "redundant-in-cluster";
}

/** Minutes to pause after a call with never-started runs. */
export function nextPause(previous?: number): number {
  return previous === undefined ? 10 : Math.min(previous * 2, 60);
}
