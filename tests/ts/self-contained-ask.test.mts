// node --test tests/ts/self-contained-ask.test.mts
//
// runtime/hooks/self-contained-ask.mts: a Stop hook in which a model judges
// whether the final reply asks the user something it does not spell out. These
// tests cover the hook contract around the judge, with the judge stubbed: a
// function stub for decide(), a fake `claude` on PATH for the process. Whether
// the real judge reads replies well is measured on real transcripts and by the
// agent e2e scenarios (tests/agent-e2e/reask-*), not here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  claudeJudge, decide, judgeArgs, JUDGE_TIMEOUT_MS, type Judge, type Verdict,
} from "../../runtime/hooks/self-contained-ask.mts";

const HOOK = join(import.meta.dirname, "../../runtime/hooks/self-contained-ask.mts");
const REPLY = "CI is green.\n\nThe review-tally question (A/B/C) is still open.";
const QUOTE = "The review-tally question (A/B/C) is still open.";
const LEANS: Verdict = { asks_user: true, self_contained: false, quote: QUOTE };
const CLI = { CLAUDE_CODE_ENTRYPOINT: "cli" };

/** A judge stub that records what it was shown. */
function stub(verdict: Verdict | null): Judge & { seen: string[] } {
  const seen: string[] = [];
  const judge = (message: string): Verdict | null => {
    seen.push(message);
    return verdict;
  };
  return Object.assign(judge, { seen });
}

test("blocks a reply the judge finds leaning on earlier context, quoting the ask", () => {
  const judge = stub(LEANS);
  const out = decide({ hook_event_name: "Stop", last_assistant_message: REPLY }, judge, CLI);
  assert.equal(out?.decision, "block");
  assert.ok(out?.reason?.includes(QUOTE), out?.reason);
  assert.match(out?.reason ?? "", /what is being decided/);
  assert.equal(out?.systemMessage, undefined);
  // The judge sees the final message itself, and nothing else.
  assert.deepEqual(judge.seen, [REPLY]);
});

test("passes a self-contained ask, a reply with no ask, and a failed judge", () => {
  for (const verdict of [
    { asks_user: true, self_contained: true, quote: "" },
    { asks_user: false, self_contained: true, quote: "" },
    // asks_user false wins even if the model also said not self-contained.
    { asks_user: false, self_contained: false, quote: "x" },
    null,
  ]) {
    assert.equal(decide({ last_assistant_message: REPLY }, stub(verdict), CLI), null, JSON.stringify(verdict));
  }
});

test("after a Stop hook already blocked: a notice for the user, never a second block", () => {
  const out = decide({ last_assistant_message: REPLY, stop_hook_active: true }, stub(LEANS), CLI);
  assert.equal(out?.decision, undefined);
  assert.equal(out?.reason, undefined);
  assert.ok(out?.systemMessage?.includes(QUOTE), out?.systemMessage);
  assert.equal(decide({ last_assistant_message: REPLY, stop_hook_active: true },
    stub({ asks_user: true, self_contained: true, quote: "" }), CLI), null);
});

test("the block reason opens with the fixed text the e2e graders look for; the notice does not", () => {
  // tests/agent-e2e/reask-*/ grade "the hook blocked" on this exact opening in
  // transcript.jsonl, where a systemMessage notice also lands ("Stop says: ...").
  const opening = "Ask guard: this reply asks something it does not spell out here";
  const block = decide({ last_assistant_message: REPLY }, stub(LEANS), CLI);
  const notice = decide({ last_assistant_message: REPLY, stop_hook_active: true }, stub(LEANS), CLI);
  assert.ok(block?.reason?.startsWith(opening), block?.reason);
  assert.ok(!notice?.systemMessage?.includes(opening), notice?.systemMessage);
});

test("an empty quote still blocks, without an empty bullet", () => {
  const out = decide({ last_assistant_message: REPLY }, stub({ ...LEANS, quote: "  " }), CLI);
  assert.equal(out?.decision, "block");
  assert.ok(!out?.reason?.includes('- ""'), out?.reason);
});

test("payloads without a message, or from a subagent, never reach the judge", () => {
  const judge = stub(LEANS);
  for (const payload of [{}, null, [], "text", { last_assistant_message: 42 },
    { last_assistant_message: "  \n" }, { last_assistant_message: REPLY, agent_id: "a1" }]) {
    assert.equal(decide(payload, judge, CLI), null, JSON.stringify(payload));
  }
  assert.deepEqual(judge.seen, []);
});

test("scope: headless SDK runs are skipped unless switched on; 0 turns it off", () => {
  const p = { last_assistant_message: REPLY };
  assert.equal(decide(p, stub(LEANS), { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }), null);
  assert.equal(decide(p, stub(LEANS), { CLAUDE_CODE_ENTRYPOINT: "sdk-cli", CLAUDE_SELF_CONTAINED_ASK: "1" })?.decision, "block");
  assert.equal(decide(p, stub(LEANS), { CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_SELF_CONTAINED_ASK: "0" }), null);
  assert.equal(decide(p, stub(LEANS), { CLAUDE_CODE_ENTRYPOINT: "claude-vscode" })?.decision, "block");
  assert.equal(decide(p, stub(LEANS), {})?.decision, "block");
});

test("the judge runs isolated: no tools, no MCP, no hooks, no settings, schema-bound", () => {
  const args = judgeArgs();
  const after = (flag: string): string | undefined => args[args.indexOf(flag) + 1];
  assert.equal(after("--tools"), "");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(args.includes("--no-session-persistence"));
  assert.equal(after("--setting-sources"), "");
  assert.deepEqual(JSON.parse(after("--settings") ?? "{}"), { disableAllHooks: true });
  const schema: unknown = JSON.parse(after("--json-schema") ?? "{}");
  assert.deepEqual((schema as { required?: unknown }).required, ["asks_user", "self_contained", "quote"]);
});

// The process, with a fake `claude` on PATH standing in for the model.
const BIN = mkdtempSync(join(tmpdir(), "self-contained-ask-"));
const FAKE = join(BIN, "claude");
writeFileSync(FAKE, [
  "#!/bin/sh",
  'cat > "$FAKE_LOG.stdin"',
  'printf "%s\\n" "$@" > "$FAKE_LOG.args"',
  'case "$FAKE_MODE" in',
  '  fail) exit 1 ;;',
  '  garbage) echo "not json"; exit 0 ;;',
  '  killed) kill -9 $$ ;;',
  '  slow) exec sleep 10 ;;',
  'esac',
  'printf \'{"result":"","structured_output":%s}\' "$FAKE_VERDICT"',
].join("\n"));
chmodSync(FAKE, 0o755);
after(() => rmSync(BIN, { recursive: true, force: true }));

function run(stdin: string, verdict: Verdict, mode = "ok"): { status: number | null; stdout: string; log: string } {
  const log = join(BIN, `call-${Math.random().toString(36).slice(2)}`);
  const p = spawnSync(process.execPath, [HOOK], {
    input: stdin,
    encoding: "utf8",
    env: { PATH: `${BIN}:${process.env.PATH ?? ""}`, CLAUDE_CODE_ENTRYPOINT: "cli",
      FAKE_LOG: log, FAKE_MODE: mode, FAKE_VERDICT: JSON.stringify(verdict) },
  });
  return { status: p.status, stdout: p.stdout, log };
}

test("process: a leaning reply prints a block decision and exits 0", () => {
  const p = run(JSON.stringify({ hook_event_name: "Stop", last_assistant_message: REPLY }), LEANS);
  assert.equal(p.status, 0);
  const out = JSON.parse(p.stdout) as { decision?: unknown; reason?: unknown };
  assert.equal(out.decision, "block");
  assert.ok(String(out.reason).includes(QUOTE));
  // The model got the reply as data, and the isolating flags.
  assert.ok(readFileSync(`${p.log}.stdin`, "utf8").includes(`<message>\n${REPLY}\n</message>`));
  assert.ok(readFileSync(`${p.log}.args`, "utf8").split("\n").includes("--json-schema"));
});

test("process: stop_hook_active prints only a systemMessage", () => {
  const p = run(JSON.stringify({ last_assistant_message: REPLY, stop_hook_active: true }), LEANS);
  assert.equal(p.status, 0);
  assert.deepEqual(Object.keys(JSON.parse(p.stdout) as object), ["systemMessage"]);
});

test("process: fails open, printing nothing and exiting 0", () => {
  const leaning = JSON.stringify({ last_assistant_message: REPLY });
  const cases: [string, string, Verdict][] = [
    ["self-contained", leaning, { asks_user: true, self_contained: true, quote: "" }],
    ["judge exits 1", leaning, LEANS],
    ["judge prints garbage", leaning, LEANS],
    ["judge killed", leaning, LEANS],
    ["unparseable stdin", "not json", LEANS],
    ["array stdin", "[]", LEANS],
  ];
  const modes: Record<string, string> = { "judge exits 1": "fail", "judge prints garbage": "garbage", "judge killed": "killed" };
  for (const [name, stdin, verdict] of cases) {
    const p = run(stdin, verdict, modes[name] ?? "ok");
    assert.equal(p.status, 0, name);
    assert.equal(p.stdout, "", name);
  }
});

test("process: a judge answer that breaks the schema is ignored", () => {
  const p = run(JSON.stringify({ last_assistant_message: REPLY }), { asks_user: "yes" } as unknown as Verdict);
  assert.equal(p.status, 0);
  assert.equal(p.stdout, "");
});

/** Calls the real claudeJudge in-process against the fake `claude`. */
function withFake<T>(mode: string, verdict: Verdict, fn: (log: string) => T): T {
  const log = join(BIN, `inproc-${Math.random().toString(36).slice(2)}`);
  const saved = { ...process.env };
  Object.assign(process.env, { PATH: `${BIN}:${process.env.PATH ?? ""}`, FAKE_LOG: log, FAKE_MODE: mode,
    FAKE_VERDICT: JSON.stringify(verdict) });
  try {
    return fn(log);
  } finally {
    process.env = saved;
  }
}

test("judge: a judge that outlasts its timeout is killed and counts as no verdict", () => {
  const started = Date.now();
  const verdict = withFake("slow", LEANS, () => claudeJudge(REPLY, 300));
  assert.equal(verdict, null);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
});

test("judge: a long reply reaches the judge whole, its top included", () => {
  // Options defined at the top answer an ask at the end; a judge shown only the
  // tail sent such a reply back (CodeRabbit, PR #133).
  const long = "HEAD-MARKER " + "x".repeat(50_000) + " TAIL-MARKER";
  const stdin = withFake("ok", LEANS, (log) => {
    assert.deepEqual(claudeJudge(long), LEANS);
    return readFileSync(`${log}.stdin`, "utf8");
  });
  assert.ok(stdin.includes(`<message>\n${long}\n</message>`));
});

test("settings.json gives the hook more time than the judge, so the judge is never orphaned", () => {
  const settings = JSON.parse(readFileSync(join(import.meta.dirname, "../../runtime/settings.json"), "utf8")) as {
    hooks: Record<string, { hooks?: { command?: string; timeout?: number }[] }[]>;
  };
  const timeouts = Object.values(settings.hooks).flat().flatMap((e) => e.hooks ?? [])
    .filter((h) => h.command?.includes("self-contained-ask.mts"))
    .map((h) => (h.timeout ?? 600) * 1000);
  assert.ok(timeouts.length > 0);
  // Five seconds for node's start and the hook's own work around the judge.
  for (const t of timeouts) assert.ok(t >= JUDGE_TIMEOUT_MS + 5000, `${t} ms vs judge ${JUDGE_TIMEOUT_MS} ms`);
});
