// The open_review ticket and the two tool results, as the server emits them
// and the hook reads them back out of the PostToolUse tool_response.
import * as z from "zod/v4";

export const SHA = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
export const SHA256 = z.string().regex(/^[0-9a-f]{64}$/);

export const Ticket = z.object({
  nonce: z.uuid(),
  top: z.string().startsWith("/"),
  sha: SHA,
  base: SHA,
  diff_sha256: SHA256,
  diff_path: z.string().startsWith("/"),
  diff_bytes: z.number().int().nonnegative(),
  oversize: z.boolean(),
  /** `git config --get remote.origin.url` at top, raw; status-flush is the one place that parses it. */
  origin_url: z.string().nullable(),
});
export type Ticket = z.infer<typeof Ticket>;

export const OpenReviewResult = z.object({ ticket: Ticket, summary: z.string().optional() });
export type OpenReviewResult = z.infer<typeof OpenReviewResult>;

export const SmokeTicket = z.object({
  nonce: z.uuid(),
  kind: z.literal("smoke"),
  top: z.string().startsWith("/"),
  sha: SHA,
  base: SHA,
  origin_url: z.string().nullable(),
  tree_path: z.string().startsWith("/"),
  diff_path: z.string().startsWith("/"),
  diff_sha256: SHA256,
});
export type SmokeTicket = z.infer<typeof SmokeTicket>;

export const OpenSmokeResult = z.object({ ticket: SmokeTicket });
export type OpenSmokeResult = z.infer<typeof OpenSmokeResult>;

export const SmokeVerdict = z.object({
  verdict: z.enum(["PASS", "FAIL"]),
  summary: z.string().min(1).max(140),
  instructions: z.string().nullable(),
});
export type SmokeVerdict = z.infer<typeof SmokeVerdict>;

export const SubmitSmokeResult = z.object({ accepted: z.literal(true), ticket: SmokeTicket, verdict: SmokeVerdict });
export type SubmitSmokeResult = z.infer<typeof SubmitSmokeResult>;

export const SEVERITIES = ["BLOCKER", "HIGH", "MEDIUM", "LOW"] as const;
export const BLOCKING: ReadonlySet<string> = new Set(["BLOCKER", "HIGH"]);

/** What the hook needs of a verdict; the server validated the whole object against the schema. */
export const VerdictCore = z.object({
  verdict: z.enum(["PASS", "PASS_WITH_FIXES", "BLOCKS"]),
  findings: z.array(z.object({ severity: z.enum(SEVERITIES) })),
});
export type VerdictCore = z.infer<typeof VerdictCore>;

export const SubmitResult = z.object({ accepted: z.literal(true), ticket: Ticket, verdict: VerdictCore });
export type SubmitResult = z.infer<typeof SubmitResult>;

export function nBlocking(v: VerdictCore): number {
  return v.findings.filter((f) => BLOCKING.has(f.severity)).length;
}

/** MCP content blocks as PostToolUse delivers them: [{type: "text", text}]. */
const ContentBlocks = z.array(z.object({ type: z.string(), text: z.string().optional() }));

/** The JSON object in the first text block, parsed by `schema`; null for anything else. */
export function parseToolResponse<T>(response: unknown, schema: z.ZodType<T>): T | null {
  const blocks = ContentBlocks.safeParse(response);
  if (!blocks.success) return null;
  const text = blocks.data.find((b) => b.type === "text")?.text;
  if (text === undefined) return null;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? parsed.data : null;
}
