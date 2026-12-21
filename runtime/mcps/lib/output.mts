import type { CallToolResult } from "@modelcontextprotocol/server";

import { redact } from "./redact.mts";
import type { RunResult } from "./run.mts";

function trailer(r: RunResult): string {
  if (r.timedOut) return "--- timed out ---";
  return r.exitCode === undefined ? `--- killed by ${r.signal} ---` : `--- exit ${r.exitCode} ---`;
}

/** A child's output as the model sees it: redacted, then cut to `limit` characters. */
export function commandResult(r: RunResult, opts: { limit: number; tag: string }): CallToolResult {
  const parts = [r.stdout.trimEnd(), r.stderr ? `--- stderr ---\n${r.stderr.trimEnd()}` : "", trailer(r)];
  let body = redact(parts.filter(Boolean).join("\n"));
  if (body.length > opts.limit) body = `${body.slice(0, opts.limit)}\n${opts.tag} output truncated`;
  return r.exitCode === 0 ? { content: [{ type: "text", text: body }] } : { content: [{ type: "text", text: body }], isError: true };
}
