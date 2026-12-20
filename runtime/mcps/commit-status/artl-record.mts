// PostToolUse hook on `mcp__artl_verdict__.*|Agent`: witnesses an advisor's
// review and appends it to ~/.local/state/commit-status/artl.jsonl.
//
// - Agent with subagent_type advisor -> a `dispatch` record (prompt hash,
//   model, background), keyed by the launched agent's id.
// - open_review by an advisor -> `started`; an accepted submit_verdict by an
//   advisor -> `verdict`. A rejected call fires PostToolUseFailure, not this.
//
// Every field comes from the server's tool_response (the ticket) or the
// payload's metadata, never from tool_input, except the dispatch prompt that
// gets hashed. No git runs here: the server already read origin_url and
// re-checked HEAD. A foreground advisor's tool calls arrive before its Agent
// completion, so no record waits for another; status-flush joins them.
// Always exits 0 with no output.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as z from "zod/v4";

import { statePaths, type StatePaths } from "./lib/paths.mts";
import { appendRecord, type ArtlRecord } from "./lib/records.mts";
import { nBlocking, OpenReviewResult, parseToolResponse, SubmitResult, type Ticket } from "./lib/ticket.mts";

export const OPEN_REVIEW = "mcp__artl_verdict__open_review";
export const SUBMIT_VERDICT = "mcp__artl_verdict__submit_verdict";
const ADVISOR = "advisor";

const Payload = z.object({
  hook_event_name: z.literal("PostToolUse"),
  session_id: z.string().min(1),
  tool_name: z.string(),
  tool_input: z.unknown(),
  tool_response: z.unknown(),
  agent_id: z.string().nullish(),
  agent_type: z.string().nullish(),
});
type Payload = z.infer<typeof Payload>;

const AgentInput = z.object({ prompt: z.string(), subagent_type: z.string(), model: z.string().optional() });
const AgentResponse = z.object({ agentId: z.string().min(1), status: z.string(), resolvedModel: z.string().optional() });

export interface RecordOptions {
  readonly paths: StatePaths;
  readonly now: Date;
}

function dispatch(p: Payload, ts: string): ArtlRecord | null {
  const input = AgentInput.safeParse(p.tool_input);
  const response = AgentResponse.safeParse(p.tool_response);
  if (!input.success || !response.success || input.data.subagent_type !== ADVISOR) return null;
  return {
    v: 1, kind: "dispatch", ts, session_id: p.session_id, agent_id: response.data.agentId,
    prompt_sha256: createHash("sha256").update(input.data.prompt).digest("hex"),
    model: response.data.resolvedModel ?? input.data.model ?? null,
    background: response.data.status === "async_launched",
  };
}

function reviewFields(p: Payload, ts: string, agentId: string, t: Ticket) {
  return {
    v: 1 as const, ts, session_id: p.session_id, agent_id: agentId, origin_url: t.origin_url, top: t.top, sha: t.sha,
    base: t.base, diff_sha256: t.diff_sha256, nonce: t.nonce,
  };
}

/** The record this PostToolUse payload yields, already appended; null when it yields none. */
export function recordEvent(raw: unknown, opts: RecordOptions): ArtlRecord | null {
  const parsed = Payload.safeParse(raw);
  if (!parsed.success) return null;
  const p = parsed.data;
  const ts = opts.now.toISOString();
  let record: ArtlRecord | null = null;
  if (p.tool_name === "Agent") {
    record = dispatch(p, ts);
  } else if (p.agent_type === ADVISOR && p.agent_id) {
    if (p.tool_name === OPEN_REVIEW) {
      const res = parseToolResponse(p.tool_response, OpenReviewResult);
      if (res) record = { ...reviewFields(p, ts, p.agent_id, res.ticket), kind: "started" };
    } else if (p.tool_name === SUBMIT_VERDICT) {
      const res = parseToolResponse(p.tool_response, SubmitResult);
      if (res) {
        record = {
          ...reviewFields(p, ts, p.agent_id, res.ticket), kind: "verdict",
          verdict: res.verdict.verdict, n_blocking: nBlocking(res.verdict),
        };
      }
    }
  }
  if (record) appendRecord(opts.paths.artl, record);
  return record;
}

if (import.meta.main) {
  try {
    recordEvent(JSON.parse(readFileSync(0, "utf8")), { paths: statePaths(), now: new Date() });
  } catch (err) {
    process.stderr.write(`artl-record: ${String(err)}\n`);
  }
}
