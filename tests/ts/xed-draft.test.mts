// node --test tests/ts/xed-draft.test.mts
//
// The xed-draft MCP server against a fake editor: a shell script that copies
// its stdin to a file, so the test sees exactly what Xed would have loaded.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { openDraft } from "../../runtime/mcps/xed-draft/server.mts";

const SERVER = new URL("../../runtime/mcps/xed-draft/server.mts", import.meta.url).pathname;
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function fakeEditor(body: string): { editor: string; out: string; dir: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), "xed-draft-"));
  dirs.push(dir);
  const out = join(dir, "received.txt");
  const editor = join(dir, "xed");
  writeFileSync(editor, `#!/bin/sh\n[ "$1" = "-" ] || exit 64\n${body.replaceAll("OUT", out).replaceAll("DIR", dir)}\n`);
  chmodSync(editor, 0o755);
  return { editor, out, dir, log: join(dir, "state", "xed.log") };
}

async function waitFor(path: string, ms = 1000): Promise<string> {
  for (let i = 0; i < ms / 20 && !existsSync(path); i++) await sleep(20);
  return readFileSync(path, "utf8");
}

test("the e2e stub serves exactly the server's tool definition", () => {
  const read = (rel: string): unknown => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
  assert.deepEqual(read("../agent-e2e/_lib/xed_draft_tool.json"), read("../../runtime/mcps/xed-draft/tool.json"));
});

test("hands the text to the editor on stdin, as given", async () => {
  const { editor, out, log } = fakeEditor("cat > OUT");
  const text = "git push origin feat/x\nhej — åäö\n";
  assert.equal(await openDraft(text, editor, 2000, log), null);
  assert.equal(await waitFor(out), text);
});

test("an editor that stays running (first Xed instance) still succeeds", async () => {
  const { editor, out, log } = fakeEditor("cat > OUT; sleep 5");
  const started = Date.now();
  assert.equal(await openDraft("draft", editor, 300, log), null);
  assert.ok(Date.now() - started < 2000, "must not wait for the editor to exit");
  assert.equal(await waitFor(out), "draft");
});

test("a non-zero exit is reported with this run's stderr, read back from the log", async () => {
  const { editor, log } = fakeEditor("cat >/dev/null; echo 'cannot open display: :0' >&2; exit 1");
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, "an older run's warning\n");
  const err = await openDraft("x", editor, 2000, log);
  assert.equal(err, `${editor} exited 1: cannot open display: :0`);
});

test("a long-lived editor survives writing to stderr after the call returned", async () => {
  // The primary Xed instance outlives the call; a closed stderr pipe would kill
  // it with SIGPIPE on its next GTK warning, and the unsaved draft with it.
  const { editor, dir, log } = fakeEditor("cat >/dev/null; sleep 1; echo late-warning >&2; touch DIR/alive");
  assert.equal(await openDraft("draft", editor, 300, log), null);
  await waitFor(join(dir, "alive"), 3000);
  assert.match(readFileSync(log, "utf8"), /late-warning/);
});

test("an unopenable log still opens the draft", async () => {
  const { editor, out, dir } = fakeEditor("cat > OUT; echo warn >&2");
  writeFileSync(join(dir, "not-a-dir"), "");
  assert.equal(await openDraft("draft", editor, 2000, join(dir, "not-a-dir", "xed.log")), null);
  assert.equal(await waitFor(out), "draft");
});

test("the text never reaches the log", async () => {
  const { editor, log } = fakeEditor("cat >/dev/null; echo warn >&2; exit 0");
  assert.equal(await openDraft("SECRET-DRAFT-TEXT", editor, 2000, log), null);
  assert.doesNotMatch(readFileSync(log, "utf8"), /SECRET-DRAFT-TEXT/);
});

test("a missing editor is reported", async () => {
  const { log } = fakeEditor("exit 0");
  const err = await openDraft("x", "/nonexistent/xed", 2000, log);
  assert.match(err ?? "", /could not start/);
});

test("speaks MCP over stdio: initialize, tools/list, tools/call", async () => {
  // Each run appends its text and a "|", so a draft opened by the id-less call shows up.
  const { editor, out } = fakeEditor("cat >> OUT; printf '|' >> OUT");
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, XED_DRAFT_EDITOR: editor, XDG_STATE_HOME: join(dirname(editor), "state") }, stdio: ["pipe", "pipe", "inherit"],
  });
  const replies: Array<{ id: number; result?: { [k: string]: unknown }; error?: unknown }> = [];
  let buf = "";
  proc.stdout.on("data", (b: Buffer) => {
    buf += b.toString("utf8");
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) { replies.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
  });
  const call = async (id: number, method: string, params: object = {}): Promise<(typeof replies)[number]> => {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    for (let n = 0; n < 200; n++) {
      const r = replies.find((x) => x.id === id);
      if (r) return r;
      await sleep(20);
    }
    throw new Error(`no reply to ${method}`);
  };
  try {
    const init = await call(1, "initialize", { protocolVersion: "2025-06-18" });
    assert.equal(init.result?.["protocolVersion"], "2025-06-18");
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    // An id-less tools/call is a notification: it must not open a draft.
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "open_draft", arguments: { text: "notification" } } })}\n`);
    const list = await call(2, "tools/list");
    const toolJson: unknown = JSON.parse(readFileSync(new URL("../../runtime/mcps/xed-draft/tool.json", import.meta.url), "utf8"));
    assert.deepEqual(list.result?.["tools"], [toolJson]);
    assert.equal((toolJson as { name: string }).name, "open_draft");
    const ok = await call(3, "tools/call", { name: "open_draft", arguments: { text: "a\nb" } });
    assert.equal(ok.result?.["isError"], undefined);
    await waitFor(out);
    await sleep(300);
    assert.equal(readFileSync(out, "utf8"), "a\nb|", "only the request with an id opened a draft");
    const bad = await call(4, "tools/call", { name: "open_draft", arguments: { text: "" } });
    assert.equal(bad.result?.["isError"], true);
    const unknown = await call(5, "nope");
    assert.equal((unknown.error as { code?: number } | undefined)?.code, -32601);
    assert.deepEqual(replies.map((r) => r.id), [1, 2, 3, 4, 5], "the notification got no reply");
  } finally {
    proc.kill();
  }
});
