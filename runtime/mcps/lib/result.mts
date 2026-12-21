import type { CallToolResult } from "@modelcontextprotocol/server";

export function text(body: string): CallToolResult {
  return { content: [{ type: "text", text: body }] };
}

/** A refusal or failure the model should see as one (isError), not a protocol error. */
export function failure(body: string): CallToolResult {
  return { content: [{ type: "text", text: body }], isError: true };
}
