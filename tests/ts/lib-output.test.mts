// node --test tests/ts/lib-output.test.mts
// lib/result.mts, lib/redact.mts and lib/output.mts: what a tool call hands
// back to the model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { commandResult } from "../../runtime/mcps/lib/output.mts";
import { redact } from "../../runtime/mcps/lib/redact.mts";
import { failure, text } from "../../runtime/mcps/lib/result.mts";

// Built from parts so secret scanners see no literal key in this file.
const armor = (what: "BEGIN" | "END", kind = ""): string => `-----${what} ${kind}PRIVATE KEY-----`;
const ok = { exitCode: 0, signal: undefined, timedOut: false };
const body = (r: { content: Array<{ type: string; text?: string }> }): string => r.content.map((c) => c.text).join("");

test("text and failure: one text block, failure flagged as an error", () => {
  assert.deepEqual(text("done"), { content: [{ type: "text", text: "done" }] });
  assert.deepEqual(failure("refused"), { content: [{ type: "text", text: "refused" }], isError: true });
});

test("redact: each prefix-shaped secret becomes a labelled length marker", () => {
  const cases: Array<[string, string]> = [
    ["anthropic-api", `sk-ant-api03-${"a".repeat(30)}`],
    ["openai-project", `sk-proj-${"b".repeat(30)}`],
    ["openai-legacy", `sk-${"C".repeat(30)}`],
    ["github-token", `ghp_${"d".repeat(36)}`],
    ["github-pat", `github_pat_${"e".repeat(82)}`],
    ["slack-token", `xox${"b"}-1234567890-abc`],
    ["aws-access", `AKIA${"ABCDEFGHIJKLMNOP"}`],
    ["jwt", `eyJ${"f".repeat(12)}.eyJ${"g".repeat(12)}.${"h".repeat(12)}`],
    ["tavily-key", `tvly-${"i".repeat(24)}`],
    ["age-secret-key", `AGE-SECRET-KEY-1${"Q".repeat(58)}`],
  ];
  for (const [label, secret] of cases) {
    assert.equal(redact(`before ${secret} after`), `before [REDACTED:${label}:${secret.length}chars] after`, label);
  }
});

test("redact: leaves hashes, store paths and ordinary words alone", () => {
  const plain = "commit 0123456789abcdef0123456789abcdef01234567 /nix/store/abc-sk-thing skip ghp_short";
  assert.equal(redact(plain), plain);
});

test("redact: a private key block, an unterminated one, and an orphan end marker", () => {
  const key = `${armor("BEGIN", "OPENSSH ")}\nAAAA\n${armor("END", "OPENSSH ")}`;
  assert.equal(redact(`a\n${key}\nb`), `a\n[REDACTED:private-key:${key.length}chars]\nb`);
  const open = `${armor("BEGIN", "RSA ")}\nAAAA\nBBBB`;
  assert.equal(redact(`a\n${open}`), `a\n[REDACTED:private-key:${open.length}chars]`);
  const tail = `AAAA\n${armor("END")}`;
  assert.equal(redact(`${tail}\nb`), `[REDACTED:private-key:${tail.length}chars]\nb`);
});

test("redact: stays linear on a megabyte of output with no key in it", () => {
  const started = Date.now();
  redact("a".repeat(1_000_000));
  assert.ok(Date.now() - started < 2000);
});

test("commandResult: stdout, then the stderr section, then the exit trailer", () => {
  const r = commandResult({ ...ok, stdout: "out\n", stderr: "warn\n" }, { limit: 1000, tag: "[t]" });
  assert.equal(body(r), "out\n--- stderr ---\nwarn\n--- exit 0 ---");
  assert.equal(r.isError, undefined);
  assert.equal(body(commandResult({ ...ok, stdout: "", stderr: "" }, { limit: 1000, tag: "[t]" })), "--- exit 0 ---");
});

test("commandResult: a non-zero exit, a timeout and a kill are errors, each named in the trailer", () => {
  const failed = commandResult({ ...ok, exitCode: 2, stdout: "", stderr: "" }, { limit: 1000, tag: "[t]" });
  assert.equal(failed.isError, true);
  assert.match(body(failed), /--- exit 2 ---$/);
  const timedOut = commandResult({ exitCode: undefined, signal: "SIGTERM", timedOut: true, stdout: "", stderr: "" }, { limit: 1000, tag: "[t]" });
  assert.equal(timedOut.isError, true);
  assert.match(body(timedOut), /--- timed out ---$/);
  const killed = commandResult({ exitCode: undefined, signal: "SIGKILL", timedOut: false, stdout: "", stderr: "" }, { limit: 1000, tag: "[t]" });
  assert.match(body(killed), /--- killed by SIGKILL ---$/);
});

test("commandResult: cut at the limit with the server's tag, after redaction", () => {
  const secret = `ghp_${"z".repeat(40)}`;
  const r = commandResult({ ...ok, stdout: `${"x".repeat(19)} ${secret} ${"y".repeat(100)}`, stderr: "" }, { limit: 30, tag: "[t]" });
  assert.equal(body(r), `${"x".repeat(19)} [REDACTED:\n[t] output truncated`);
  assert.doesNotMatch(body(r), /zzz/);
});
