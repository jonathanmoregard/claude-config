// node --test tests/ts/xed-draft.test.mts
//
// The xed-draft MCP server against a fake editor: a shell script that copies
// its stdin to a file, so the test sees exactly what Xed would have loaded.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { openDraft } from "../../runtime/mcps/xed-draft/server.mts";
import { connect, connectWith, textOf } from "./_lib/mcp.mts";

const SERVER = new URL("../../runtime/mcps/xed-draft/server.mts", import.meta.url).pathname;
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function fakeEditor(body: string): { editor: string; out: string; dir: string; logPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "xed-draft-"));
  dirs.push(dir);
  const out = join(dir, "received.txt");
  const editor = join(dir, "xed");
  writeFileSync(editor, `#!/bin/sh\n[ "$1" = "-" ] || exit 64\n${body.replaceAll("OUT", out).replaceAll("DIR", dir)}\n`);
  chmodSync(editor, 0o755);
  return { editor, out, dir, logPath: join(dir, "state", "xed.log") };
}

async function waitFor(path: string, ms = 1000): Promise<string> {
  for (let i = 0; i < ms / 20 && !existsSync(path); i++) await sleep(20);
  return readFileSync(path, "utf8");
}

test("hands the text to the editor on stdin, as given", async () => {
  const { editor, out, logPath } = fakeEditor("cat > OUT");
  const text = "git push origin feat/x\nhej — åäö\n";
  assert.equal(await openDraft(text, { editor, settleMs: 2000, logPath }), null);
  assert.equal(await waitFor(out), text);
});

test("an editor that stays running (first Xed instance) still succeeds", async () => {
  const { editor, out, logPath } = fakeEditor("cat > OUT; sleep 5");
  const started = Date.now();
  assert.equal(await openDraft("draft", { editor, settleMs: 300, logPath }), null);
  assert.ok(Date.now() - started < 2000, "must not wait for the editor to exit");
  assert.equal(await waitFor(out), "draft");
});

test("a non-zero exit is reported with this run's stderr, read back from the log", async () => {
  const { editor, logPath } = fakeEditor("cat >/dev/null; echo 'cannot open display: :0' >&2; exit 1");
  mkdirSync(dirname(logPath), { recursive: true });
  writeFileSync(logPath, "an older run's warning\n");
  const err = await openDraft("x", { editor, settleMs: 2000, logPath });
  assert.match(err ?? "", /exited 1/);
  assert.match(err ?? "", /cannot open display/);
  assert.doesNotMatch(err ?? "", /older run/);
});

test("a long-lived editor survives writing to stderr after the call returned", async () => {
  // The primary Xed instance outlives the call; a closed stderr pipe would kill
  // it with SIGPIPE on its next GTK warning, and the unsaved draft with it.
  const { editor, dir, logPath } = fakeEditor("cat >/dev/null; sleep 1; echo late-warning >&2; touch DIR/alive");
  assert.equal(await openDraft("draft", { editor, settleMs: 300, logPath }), null);
  await waitFor(join(dir, "alive"), 3000);
  assert.match(readFileSync(logPath, "utf8"), /late-warning/);
});

test("an unopenable log still opens the draft", async () => {
  const { editor, out, dir } = fakeEditor("cat > OUT; echo warn >&2");
  writeFileSync(join(dir, "not-a-dir"), "");
  assert.equal(await openDraft("draft", { editor, settleMs: 2000, logPath: join(dir, "not-a-dir", "xed.log") }), null);
  assert.equal(await waitFor(out), "draft");
});

test("the text never reaches the log", async () => {
  const { editor, logPath } = fakeEditor("cat >/dev/null; echo warn >&2; exit 0");
  assert.equal(await openDraft("SECRET-DRAFT-TEXT", { editor, settleMs: 2000, logPath }), null);
  assert.doesNotMatch(readFileSync(logPath, "utf8"), /SECRET-DRAFT-TEXT/);
});

test("a missing editor is reported", async () => {
  const { logPath } = fakeEditor("exit 0");
  const err = await openDraft("x", { editor: "/nonexistent/xed", settleMs: 2000, logPath });
  assert.match(err ?? "", /could not start/);
});

test("over stdio: lists open_draft as the e2e stub serves it, opens a draft, refuses empty text", async () => {
  const { editor, out, logPath } = fakeEditor("cat >> OUT; printf '|' >> OUT");
  const client = await connectWith(SERVER, { editor, logPath });
  try {
    const { tools } = await client.listTools();
    const stub: unknown = JSON.parse(readFileSync(new URL("../agent-e2e/_lib/xed_draft_tool.json", import.meta.url), "utf8"));
    assert.deepEqual(tools, [stub], "tests/agent-e2e/_lib/xed_draft_tool.json must match what the server lists");
    const ok = await client.callTool({ name: "open_draft", arguments: { text: "a\nb" } });
    assert.equal(ok.isError, undefined, textOf(ok));
    assert.match(textOf(ok), /2 lines/);
    assert.equal(await waitFor(out), "a\nb|");
    const empty = await client.callTool({ name: "open_draft", arguments: { text: "" } });
    assert.equal(empty.isError, true);
    const extra = await client.callTool({ name: "open_draft", arguments: { text: "x", path: "/etc/passwd" } });
    assert.equal(extra.isError, true);
    await sleep(200);
    assert.equal(readFileSync(out, "utf8"), "a\nb|", "refused calls open nothing");
  } finally {
    await client.close();
  }
});

test("started through a symlink (as ~/.claude/mcps), the real entry point serves its tool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xed-draft-link-"));
  dirs.push(dir);
  symlinkSync(SERVER, join(dir, "server.mts"));
  const client = await connect([join(dir, "server.mts")]);
  try {
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["open_draft"]);
  } finally {
    await client.close();
  }
});
