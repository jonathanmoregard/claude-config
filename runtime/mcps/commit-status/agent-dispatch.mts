// PreToolUse(Agent) hook: a smoke-tester dispatch carries the commit and
// nothing else, `<absolute repo top> <full commit sha>`, so the coding agent
// has no other way to steer the test. A format check on the input, never a
// judgement of the test. Every other dispatch passes with no output. Always
// exits 0; a crash prints nothing, so the dispatch goes ahead.
import { readFileSync } from "node:fs";
import * as z from "zod/v4";

export const SMOKE_TESTER = "smoke-tester";
const SMOKE_PROMPT = /^\/\S+ [0-9a-f]{40}$/;
const REASON = "smoke-tester takes only '<absolute repo top> <full commit sha>'";

const Dispatch = z.object({
  tool_name: z.literal("Agent"),
  tool_input: z.object({ subagent_type: z.literal(SMOKE_TESTER), prompt: z.unknown() }),
});

export interface Deny {
  hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string };
}

export function decide(payload: unknown): Deny | null {
  const parsed = Dispatch.safeParse(payload);
  if (!parsed.success) return null;
  const { prompt } = parsed.data.tool_input;
  if (typeof prompt === "string" && SMOKE_PROMPT.test(prompt.trim())) return null;
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: REASON } };
}

if (import.meta.main) {
  try {
    const out = decide(JSON.parse(readFileSync(0, "utf8")));
    if (out) process.stdout.write(JSON.stringify(out));
  } catch (err) {
    process.stderr.write(`agent-dispatch: ${String(err)}\n`);
  }
}
