// SessionStart: name each watched scheduled GitHub workflow whose latest
// scheduled run did not succeed or is older than twice its cadence. gh runs at
// most once a day; the cached lines are printed every session. Healthy prints
// nothing; a gh that cannot answer prints "could not check", never nothing, and
// is not cached, so the next session asks again.

import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

interface Watched {
  readonly repo: string;
  readonly workflow: string;
  readonly cadenceHours: number;
}

const WATCHED: readonly Watched[] = [
  { repo: "jonathanmoregard/nixos-config", workflow: "update-beeper.yml", cadenceHours: 24 },
  { repo: "jonathanmoregard/nixos-config", workflow: "update-signal.yml", cadenceHours: 168 },
];

const STATE = join(homedir(), ".local", "state", "claude-scheduled-workflows");
const CACHE = join(STATE, "cache.json");
const CACHE_TTL_MS = 24 * 3_600_000;
const GH_TIMEOUT_MS = 10_000;
const PREFIX = "[scheduled-workflow]";
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g;

interface Verdict {
  readonly line: string | null;
  readonly checked: boolean;
}

interface Run {
  readonly conclusion: string;
  readonly createdAt: string;
  readonly url: string;
}

async function main(): Promise<void> {
  const lines = readCache() ?? (await checkAll());
  for (const line of lines) process.stdout.write(`${line}\n`);
}

async function checkAll(): Promise<string[]> {
  const verdicts = await Promise.all(WATCHED.map(check));
  const lines = verdicts.flatMap((v) => (v.line === null ? [] : [v.line]));
  if (verdicts.every((v) => v.checked)) writeCache(lines);
  return lines;
}

async function check(w: Watched): Promise<Verdict> {
  const name = `${PREFIX} ${w.repo} ${w.workflow}:`;
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)("gh", ["run", "list", "-R", w.repo, "--workflow", w.workflow,
      "--event", "schedule", "--status", "completed", "--limit", "1",
      "--json", "conclusion,createdAt,url"], { timeout: GH_TIMEOUT_MS }));
  } catch (error) {
    return { line: `${name} could not check: ${oneLine(ghReason(error))}`, checked: false };
  }
  const runs = parseRuns(stdout);
  if (runs === undefined) {
    return { line: `${name} could not check: gh answered ${oneLine(stdout) || "nothing"}`, checked: false };
  }
  return { line: judge(name, w, runs[0]), checked: true };
}

function judge(name: string, w: Watched, latest: Run | undefined): string | null {
  if (latest === undefined) return `${name} no completed scheduled run on record`;
  if (latest.conclusion !== "success") {
    return `${name} latest scheduled run concluded ${latest.conclusion} — ${latest.url}`;
  }
  if (Date.parse(latest.createdAt) < Date.now() - 2 * w.cadenceHours * 3_600_000) {
    return `${name} no scheduled run since ${latest.createdAt} (cadence ${w.cadenceHours}h) — ${latest.url}`;
  }
  return null;
}

function parseRuns(stdout: string): Run[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  return Array.isArray(parsed) && parsed.every(isRun) ? parsed : undefined;
}

function isRun(value: unknown): value is Run {
  if (typeof value !== "object" || value === null) return false;
  const run = value as Record<string, unknown>;
  return typeof run.conclusion === "string" && typeof run.url === "string"
    && typeof run.createdAt === "string" && !Number.isNaN(Date.parse(run.createdAt));
}

function ghReason(error: unknown): string {
  if (typeof error !== "object" || error === null) return String(error);
  const failed = error as { stderr?: unknown; message?: unknown };
  const stderr = typeof failed.stderr === "string" ? failed.stderr.trim() : "";
  return stderr || (typeof failed.message === "string" ? failed.message : "gh failed");
}

function oneLine(text: string): string {
  const flat = text.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
}

function readCache(): string[] | undefined {
  try {
    if (statSync(CACHE).mtimeMs < Date.now() - CACHE_TTL_MS) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(CACHE, "utf8"));
    return Array.isArray(parsed) && parsed.every((l) => typeof l === "string") ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeCache(lines: readonly string[]): void {
  try {
    mkdirSync(STATE, { recursive: true, mode: 0o700 });
    const tmp = `${CACHE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(lines), { mode: 0o600 });
    renameSync(tmp, CACHE);
  } catch (error) {
    process.stdout.write(`${PREFIX} could not cache the check (${oneLine(String(error))}); it reruns next session\n`);
  }
}

try {
  await main();
} catch (error) {
  process.stdout.write(`${PREFIX} could not check scheduled workflows: ${oneLine(String(error))}\n`);
}
