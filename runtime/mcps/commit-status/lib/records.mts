// artl.jsonl: append-only, one JSON object per line. Each line stays under
// 4 KiB, so one O_APPEND write lands whole even with concurrent writers.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import * as z from "zod/v4";

import { SHA, SHA256 } from "./ticket.mts";

export const MAX_RECORD_BYTES = 4096;

const common = {
  v: z.literal(1),
  ts: z.iso.datetime(),
  session_id: z.string().min(1),
  agent_id: z.string().min(1),
};

export const DispatchRecord = z.object({
  ...common,
  kind: z.literal("dispatch"),
  prompt_sha256: SHA256,
  model: z.string().nullable(),
  background: z.boolean(),
});
export type DispatchRecord = z.infer<typeof DispatchRecord>;

const reviewed = {
  ...common,
  origin_url: z.string().nullable(),
  top: z.string(),
  sha: SHA,
  base: SHA,
  diff_sha256: SHA256,
  nonce: z.string().min(1),
};

export const StartedRecord = z.object({ ...reviewed, kind: z.literal("started") });
export type StartedRecord = z.infer<typeof StartedRecord>;

export const VerdictRecord = z.object({
  ...reviewed,
  kind: z.literal("verdict"),
  verdict: z.enum(["PASS", "PASS_WITH_FIXES", "BLOCKS"]),
  n_blocking: z.number().int().nonnegative(),
});
export type VerdictRecord = z.infer<typeof VerdictRecord>;

export const SmokeStartedRecord = z.object({ ...reviewed, kind: z.literal("smoke_started") });
export type SmokeStartedRecord = z.infer<typeof SmokeStartedRecord>;

export const SmokeVerdictRecord = z.object({
  ...reviewed,
  kind: z.literal("smoke_verdict"),
  verdict: z.enum(["PASS", "FAIL"]),
  summary: z.string().max(140),
});
export type SmokeVerdictRecord = z.infer<typeof SmokeVerdictRecord>;

export const ArtlRecord = z.discriminatedUnion("kind", [
  DispatchRecord, StartedRecord, VerdictRecord, SmokeStartedRecord, SmokeVerdictRecord,
]);
export type ArtlRecord = z.infer<typeof ArtlRecord>;

export function appendRecord(path: string, record: ArtlRecord): void {
  const line = `${JSON.stringify(ArtlRecord.parse(record))}\n`;
  if (Buffer.byteLength(line) >= MAX_RECORD_BYTES) throw new Error(`record of ${Buffer.byteLength(line)} bytes exceeds ${MAX_RECORD_BYTES}`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, line, { mode: 0o600 });
}

/** The lines of a JSONL file that parse as `schema` and are no older than `since`; a missing file is empty. */
export function readJsonl<T extends { ts: string }>(path: string, schema: z.ZodType<T>, since: Date): T[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: T[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      continue;
    }
    const parsed = schema.safeParse(json);
    if (parsed.success && Date.parse(parsed.data.ts) >= since.getTime()) out.push(parsed.data);
  }
  return out;
}
