// The flush: compute every status the records call for, and post the ones
// whose (state, description) changed since they were last posted, holding a
// proper-lockfile lock on published.json throughout.
//
// HTTP outcomes: 2xx posted. 422 "No commit found" (not pushed yet), 401,
// 403, 429, 5xx and network errors: kept, so a later flush retries, and
// logged each time (the hook's stderr goes nowhere, so a token that stopped
// working shows only here). Any other 4xx (other 422s included): dropped for
// that (state, description) and logged.
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { lock } from "proper-lockfile";
import * as z from "zod/v4";

import { artlStatuses } from "./artl-state.mts";
import type { StatePaths } from "./paths.mts";
import { readJsonl, SmokeStartedRecord, SmokeVerdictRecord, StartedRecord, VerdictRecord } from "./records.mts";
import { smokeStatuses } from "./smoke.mts";
import { byCommit, statusKey, type DesiredStatus, type StatusState } from "./status.mts";

export const TTL_MS = 7 * 86_400_000;

// A type alias, not an interface: Octokit's parameter type has an index signature, which only aliases satisfy.
export type StatusParams = {
  owner: string;
  repo: string;
  sha: string;
  state: StatusState;
  context: string;
  description: string;
};

/** The one Octokit method the flush uses; a real Octokit satisfies it. */
export interface StatusClient {
  readonly rest: { readonly repos: { createCommitStatus(params: StatusParams): Promise<{ status: number }> } };
}

const Entry = z.object({
  state: z.enum(["pending", "success", "failure"]),
  description: z.string(),
  /** When this (state, description) was posted; null while it is still owed. */
  posted_at: z.string().nullable(),
  /** Set when GitHub refused this (state, description) for good. */
  dropped_at: z.string().optional(),
});
type Entry = z.infer<typeof Entry>;
const Published = z.record(z.string(), Entry);
type Published = z.infer<typeof Published>;

export interface FlushOptions {
  readonly paths: StatePaths;
  readonly now: Date;
  /** null: no publisher token, so nothing is posted. */
  readonly client: StatusClient | null;
}

export interface FlushResult {
  readonly posted: string[];
  readonly owed: string[];
  readonly dropped: string[];
}

type Outcome = { outcome: "posted" | "retry" | "dropped"; detail: string };

export function classify(err: unknown): Outcome {
  const e = err as { status?: unknown; message?: unknown };
  const detail = typeof e.message === "string" ? e.message : String(err);
  if (typeof e.status !== "number") return { outcome: "retry", detail };
  const status = e.status;
  if (status === 422) return { outcome: /No commit found/i.test(detail) ? "retry" : "dropped", detail: `HTTP 422 ${detail}` };
  if (status === 401 || status === 403 || status === 429 || status >= 500) return { outcome: "retry", detail: `HTTP ${status}` };
  return { outcome: status >= 400 ? "dropped" : "retry", detail: `HTTP ${status} ${detail}` };
}

async function post(client: StatusClient, d: DesiredStatus): Promise<Outcome> {
  try {
    await client.rest.repos.createCommitStatus({
      owner: d.repo.owner, repo: d.repo.name, sha: d.sha, state: d.state, context: d.context, description: d.description,
    });
    return { outcome: "posted", detail: "" };
  } catch (err) {
    return classify(err);
  }
}

function readPublished(path: string): Published {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return {};
  }
  // A file this module did not write is not trusted to say what was posted.
  const parsed = Published.safeParse(json);
  return parsed.success ? parsed.data : {};
}

function writePublished(path: string, published: Published): void {
  const partial = `${path}.${process.pid}.tmp`;
  writeFileSync(partial, `${JSON.stringify(published, null, 1)}\n`, { mode: 0o600 });
  renameSync(partial, path);
}

type Located = { ts: string; sha: string; origin_url: string | null };

/**
 * The TTL holds per commit, not per record and not per context: a commit with
 * any record inside the window, review or smoke, counts with all its records,
 * so an aged-out BLOCKS stays sticky under a recent PASS or smoke. A commit
 * whose records are all older is left out.
 */
function liveCommits(records: readonly Located[], since: Date): Set<string> {
  return new Set([...byCommit(records, (r) => r.sha).entries()]
    .filter(([, c]) => c.records.some((r) => Date.parse(r.ts) >= since.getTime()))
    .map(([key]) => key));
}

function onLive<T extends Located>(records: readonly T[], live: ReadonlySet<string>): T[] {
  return [...byCommit(records, (r) => r.sha).entries()].filter(([key]) => live.has(key)).flatMap(([, c]) => c.records);
}

export function desiredStatuses(paths: StatePaths, now: Date): DesiredStatus[] {
  const since = new Date(now.getTime() - TTL_MS);
  const reviews = readJsonl(paths.artl, z.union([StartedRecord, VerdictRecord]));
  const smokes = readJsonl(paths.artl, z.union([SmokeStartedRecord, SmokeVerdictRecord]));
  const live = liveCommits([...reviews, ...smokes], since);
  return [...artlStatuses(onLive(reviews, live)), ...smokeStatuses(onLive(smokes, live))];
}

export async function flush(opts: FlushOptions): Promise<FlushResult> {
  const { paths, now, client } = opts;
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  const release = await lock(paths.published, {
    realpath: false, stale: 60_000, retries: { retries: 100, minTimeout: 20, maxTimeout: 500 },
  });
  try {
    const before = readPublished(paths.published);
    const after: Published = {};
    const result = { posted: [] as string[], owed: [] as string[], dropped: [] as string[] };
    const ts = now.toISOString();
    for (const d of desiredStatuses(paths, now)) {
      const key = statusKey(d);
      const prev = before[key];
      if (prev && prev.state === d.state && prev.description === d.description && (prev.posted_at || prev.dropped_at)) {
        after[key] = prev;
        continue;
      }
      const entry: Entry = { state: d.state, description: d.description, posted_at: null };
      after[key] = entry;
      if (!client) {
        result.owed.push(key);
        continue;
      }
      const { outcome, detail } = await post(client, d);
      if (outcome === "posted") {
        entry.posted_at = ts;
        result.posted.push(key);
      } else if (outcome === "dropped") {
        entry.dropped_at = ts;
        result.dropped.push(key);
        appendFileSync(paths.flushLog, `${ts} dropped ${key}: ${detail}\n`);
      } else {
        result.owed.push(key);
        appendFileSync(paths.flushLog, `${ts} retry ${key}: ${detail}\n`);
      }
    }
    // Keys no record calls for any more (aged out) are forgotten with them.
    writePublished(paths.published, after);
    if (!client) appendFileSync(paths.flushLog, `${ts} no publisher token; ${result.owed.length} statuses pending\n`);
    return result;
  } finally {
    await release();
  }
}
