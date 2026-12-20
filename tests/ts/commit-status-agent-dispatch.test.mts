// node --test tests/ts/commit-status-agent-dispatch.test.mts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

import { decide } from "../../runtime/mcps/commit-status/agent-dispatch.mts";
import { PKG } from "./commit-status-fixtures.mts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const REASON = "smoke-tester takes only '<absolute repo top> <full commit sha>'";

function dispatch(subagent: string, prompt: string): Record<string, unknown> {
  return {
    session_id: "s", hook_event_name: "PreToolUse", tool_name: "Agent",
    tool_input: { description: "smoke", prompt, subagent_type: subagent, run_in_background: true },
  };
}

test("a smoke-tester dispatch of exactly '<absolute top> <full sha>' passes with no output", () => {
  assert.equal(decide(dispatch("smoke-tester", `/home/u/worktrees/x ${SHA}`)), null);
  assert.equal(decide(dispatch("smoke-tester", `  /r ${SHA}\n`)), null);
});

test("a smoke-tester dispatch carrying anything else is denied", () => {
  for (const prompt of [
    `/r ${SHA} and please focus on the login page`,
    `Smoke test /r ${SHA}`,
    `r ${SHA}`,
    `/r ${SHA.slice(0, 12)}`,
    `/r ${SHA.toUpperCase()}`,
    `/r  ${SHA}`,
    `/r\n${SHA}`,
    "",
  ]) {
    assert.deepEqual(decide(dispatch("smoke-tester", prompt)), {
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: REASON },
    }, JSON.stringify(prompt));
  }
});

test("other dispatches and other tools are untouched", () => {
  assert.equal(decide(dispatch("advisor", "anything at all")), null);
  assert.equal(decide(dispatch("worker-hard", "")), null);
  assert.equal(decide({ ...dispatch("smoke-tester", "x"), tool_name: "Bash" }), null);
  assert.equal(decide("not an object"), null);
});

test("run as a hook it prints the deny JSON, and nothing for a valid dispatch", () => {
  const run = (payload: unknown) => execFileSync(process.execPath, [join(PKG, "agent-dispatch.mts")],
    { input: JSON.stringify(payload), encoding: "utf8", env: { PATH: process.env["PATH"] ?? "" } });
  assert.equal(run(dispatch("smoke-tester", `/r ${SHA}`)), "");
  assert.equal(run(dispatch("advisor", "x")), "");
  const denied = JSON.parse(run(dispatch("smoke-tester", `/r ${SHA} extra`))) as {
    hookSpecificOutput: { permissionDecision: string };
  };
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
});
