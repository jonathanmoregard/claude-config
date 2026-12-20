// node --test tests/ts/commit-status-artl-record.test.mts
// Payload shapes follow the 2026-12-20 hook probe (Claude Code 2.1.353): a
// subagent's MCP call carries agent_id/agent_type and its tool_response is
// the MCP content blocks; PostToolUse(Agent) carries agentId/resolvedModel.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { recordEvent } from "../../runtime/mcps/commit-status/artl-record.mts";
import { statePaths, type StatePaths } from "../../runtime/mcps/commit-status/lib/paths.mts";
import { BLOCKS, call, connect, makeRepo, PKG, tmp } from "./commit-status-fixtures.mts";

const SESSION = "343e29d8-81de-4909-a45a-3018b275136c";
const ADVISOR_ID = "ac3ac0853a23cb597";
const NOW = new Date("2026-12-20T12:00:00.000Z");

function mcpEvent(tool: "open_review" | "submit_verdict", toolInput: unknown, toolResponse: unknown,
  agentType: string | null = "advisor", agentId: string | null = ADVISOR_ID): Record<string, unknown> {
  return {
    session_id: SESSION, cwd: "/tmp/elsewhere", permission_mode: "dontAsk", model: "claude-opus-5-5",
    hook_event_name: "PostToolUse", tool_name: `mcp__artl_verdict__${tool}`, tool_input: toolInput,
    tool_response: toolResponse, tool_use_id: "toolu_x", duration_ms: 9,
    mcp_server: { name: "artl_verdict", source: "dynamic" },
    ...(agentType === null ? {} : { agent_type: agentType }), ...(agentId === null ? {} : { agent_id: agentId }),
  };
}

function agentEvent(opts: { subagent: string; background: boolean; model?: string; resolved?: string }): Record<string, unknown> {
  const prompt = "Review the change in /x. Call open_review first.";
  const response = opts.background
    ? { isAsync: true, status: "async_launched", agentId: ADVISOR_ID, description: "review", prompt,
      ...(opts.resolved ? { resolvedModel: opts.resolved } : {}) }
    : { status: "completed", prompt, agentId: ADVISOR_ID, agentType: opts.subagent, content: [],
      ...(opts.resolved ? { resolvedModel: opts.resolved } : {}) };
  return {
    session_id: SESSION, cwd: "/tmp/elsewhere", permission_mode: "dontAsk", model: "claude-opus-5-5",
    hook_event_name: "PostToolUse", tool_name: "Agent",
    tool_input: { description: "review", prompt, subagent_type: opts.subagent, run_in_background: opts.background,
      ...(opts.model ? { model: opts.model } : {}) },
    tool_response: response, tool_use_id: "toolu_a", duration_ms: 2,
  };
}

function records(paths: StatePaths): Record<string, unknown>[] {
  if (!existsSync(paths.artl)) return [];
  return readFileSync(paths.artl, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** A real open_review and submit_verdict against the server, returned as the hook would see them. */
async function reviewed() {
  const repo = makeRepo(tmp("rec"));
  const { client } = await connect();
  const opened = await call(client, "open_review", { top: repo.top });
  const ticket = (JSON.parse(opened.text) as { ticket: Record<string, unknown> }).ticket;
  const submitted = await call(client, "submit_verdict", { nonce: ticket["nonce"], verdict: BLOCKS });
  assert.equal(submitted.isError, false, submitted.text);
  const paths = statePaths(tmp("home"));
  return {
    repo, ticket, paths,
    open: mcpEvent("open_review", { top: repo.top }, opened.content),
    submit: mcpEvent("submit_verdict", { nonce: ticket["nonce"], verdict: BLOCKS }, submitted.content),
  };
}

test("an advisor's open_review appends a started record built from the ticket", async () => {
  const { repo, ticket, paths, open } = await reviewed();
  recordEvent(open, { paths, now: NOW });
  assert.deepEqual(records(paths), [{
    v: 1, kind: "started", ts: NOW.toISOString(), session_id: SESSION, agent_id: ADVISOR_ID,
    origin_url: "https://github.com/Owner/Repo.git", top: repo.top, sha: repo.head, base: repo.base,
    diff_sha256: ticket["diff_sha256"], nonce: ticket["nonce"],
  }]);
});

test("an advisor's accepted submit_verdict appends a verdict record with the blocking count", async () => {
  const { repo, ticket, paths, submit } = await reviewed();
  recordEvent(submit, { paths, now: NOW });
  const [rec] = records(paths);
  assert.equal(rec?.["kind"], "verdict");
  assert.equal(rec?.["verdict"], "BLOCKS");
  assert.equal(rec?.["n_blocking"], 1);
  assert.equal(rec?.["sha"], repo.head);
  assert.equal(rec?.["nonce"], ticket["nonce"]);
  assert.equal(rec?.["agent_id"], ADVISOR_ID);
});

test("calls by the main agent or another subagent record nothing", async () => {
  const { paths, open, submit } = await reviewed();
  for (const [type, id] of [[null, null], ["worker-hard", "a1"], ["Advisor", "a2"]] as const) {
    recordEvent({ ...open, agent_type: type, agent_id: id }, { paths, now: NOW });
    recordEvent({ ...submit, agent_type: type, agent_id: id }, { paths, now: NOW });
  }
  const { agent_type: _t, agent_id: _i, ...noAgent } = open;
  recordEvent(noAgent, { paths, now: NOW });
  assert.deepEqual(records(paths), []);
});

test("a ticket in tool_input is ignored; the record comes from the server's response", async () => {
  const { repo, ticket, paths, open, submit } = await reviewed();
  const forged = { top: "/forged", nonce: "11111111-1111-4111-8111-111111111111", sha: "f".repeat(40),
    ticket: { ...ticket, sha: "f".repeat(40), top: "/forged" }, verdict: { verdict: "PASS", verdict_reason: "", findings: [] } };
  recordEvent({ ...open, tool_input: forged }, { paths, now: NOW });
  recordEvent({ ...submit, tool_input: forged }, { paths, now: NOW });
  const recs = records(paths);
  assert.deepEqual(recs.map((r) => [r["kind"], r["sha"], r["top"], r["nonce"]]),
    [["started", repo.head, repo.top, ticket["nonce"]], ["verdict", repo.head, repo.top, ticket["nonce"]]]);
  assert.equal(recs[1]?.["verdict"], "BLOCKS");
});

test("a response that is not the server's JSON records nothing", async () => {
  const { paths, open } = await reviewed();
  for (const response of ["text", [{ type: "text", text: "ERROR: nope" }], [{ type: "text", text: "{}" }], null]) {
    recordEvent({ ...open, tool_response: response }, { paths, now: NOW });
  }
  assert.deepEqual(records(paths), []);
});

test("an advisor dispatch records the prompt hash, the resolved model and whether it runs in the background", () => {
  const paths = statePaths(tmp("home"));
  recordEvent(agentEvent({ subagent: "advisor", background: true, model: "opus", resolved: "claude-opus-5-5" }), { paths, now: NOW });
  recordEvent(agentEvent({ subagent: "advisor", background: false, model: "opus" }), { paths, now: NOW });
  recordEvent(agentEvent({ subagent: "advisor", background: false }), { paths, now: NOW });
  recordEvent(agentEvent({ subagent: "worker-hard", background: true, resolved: "x" }), { paths, now: NOW });
  const hash = createHash("sha256").update("Review the change in /x. Call open_review first.").digest("hex");
  assert.deepEqual(records(paths).map((r) => [r["kind"], r["agent_id"], r["prompt_sha256"], r["model"], r["background"]]), [
    ["dispatch", ADVISOR_ID, hash, "claude-opus-5-5", true],
    ["dispatch", ADVISOR_ID, hash, "opus", false],
    ["dispatch", ADVISOR_ID, hash, null, false],
  ]);
});

test("a foreground advisor's tool calls arrive before its Agent completion; every record is still written", async () => {
  const { paths, open, submit } = await reviewed();
  recordEvent(open, { paths, now: NOW });
  recordEvent(submit, { paths, now: NOW });
  recordEvent(agentEvent({ subagent: "advisor", background: false, resolved: "claude-fable-5-2" }), { paths, now: NOW });
  const recs = records(paths);
  assert.deepEqual(recs.map((r) => r["kind"]), ["started", "verdict", "dispatch"]);
  assert.deepEqual(new Set(recs.map((r) => r["agent_id"])), new Set([ADVISOR_ID]));
});

test("run as a hook, it reads the payload on stdin, writes under HOME and always exits 0", async () => {
  const { open } = await reviewed();
  const home = tmp("hookhome");
  const run = (input: string) => execFileSync(process.execPath, [join(PKG, "artl-record.mts")],
    { input, env: { PATH: process.env["PATH"] ?? "", HOME: home }, encoding: "utf8" });
  assert.equal(run("not json"), "");
  assert.equal(run(JSON.stringify(open)), "");
  assert.deepEqual(records(statePaths(home)).map((r) => r["kind"]), ["started"]);
});

/** A real open_smoke and submit_smoke_verdict, as the hook would see them from a smoke-tester. */
async function smoked() {
  const repo = makeRepo(tmp("smokerec"));
  const { client } = await connect();
  const opened = await call(client, "open_smoke", { top: repo.top, sha: repo.head });
  assert.equal(opened.isError, false, opened.text);
  const ticket = (JSON.parse(opened.text) as { ticket: Record<string, unknown> }).ticket;
  const verdict = { verdict: "FAIL", summary: "unit fails to start", instructions: "fix ExecStart" };
  const submitted = await call(client, "submit_smoke_verdict", { nonce: ticket["nonce"], ...verdict });
  assert.equal(submitted.isError, false, submitted.text);
  const event = (tool: string, input: unknown, content: unknown, type = "smoke-tester") => ({
    ...mcpEvent("open_review", input, content, type, "smk1"), tool_name: `mcp__artl_verdict__${tool}`,
  });
  return {
    repo, ticket, paths: statePaths(tmp("home")),
    open: event("open_smoke", { top: repo.top, sha: repo.head }, opened.content),
    submit: event("submit_smoke_verdict", { nonce: ticket["nonce"], ...verdict }, submitted.content),
    event,
  };
}

test("a smoke-tester's open_smoke and submit_smoke_verdict append smoke_started and smoke_verdict", async () => {
  const { repo, ticket, paths, open, submit } = await smoked();
  recordEvent(open, { paths, now: NOW });
  recordEvent(submit, { paths, now: NOW });
  assert.deepEqual(records(paths).map((r) => [r["kind"], r["agent_id"], r["sha"], r["nonce"], r["verdict"], r["summary"]]), [
    ["smoke_started", "smk1", repo.head, ticket["nonce"], undefined, undefined],
    ["smoke_verdict", "smk1", repo.head, ticket["nonce"], "FAIL", "unit fails to start"],
  ]);
});

test("each tool pair records only for its own agent type", async () => {
  const smoke = await smoked();
  const review = await reviewed();
  const paths = statePaths(tmp("home"));
  for (const e of [smoke.open, smoke.submit]) recordEvent({ ...e, agent_type: "advisor" }, { paths, now: NOW });
  for (const e of [smoke.open, smoke.submit]) recordEvent({ ...e, agent_type: null }, { paths, now: NOW });
  for (const e of [review.open, review.submit]) recordEvent({ ...e, agent_type: "smoke-tester" }, { paths, now: NOW });
  assert.deepEqual(records(paths), []);
});
