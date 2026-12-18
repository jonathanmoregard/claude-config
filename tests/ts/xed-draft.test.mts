// node --test tests/ts/xed-draft.test.mts
//
// The xed-draft MCP server against a fake editor: a shell script that copies
// its stdin to a file, so the test sees exactly what Xed would have loaded.
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { createServer, openDraft, type Open } from "../../runtime/mcps/xed-draft/server.mts";

async function connect(open: Open): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(open).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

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

test("the e2e stub serves exactly the tool definition the server lists", async () => {
  const client = await connect(async () => null);
  const { tools } = await client.listTools();
  const stub: unknown = JSON.parse(readFileSync(new URL("../agent-e2e/_lib/xed_draft_tool.json", import.meta.url), "utf8"));
  assert.deepEqual(JSON.parse(JSON.stringify(tools)), [stub]);
});

test("open_draft hands the text to the editor and reports the line count", async () => {
  const opened: string[] = [];
  const client = await connect(async (text) => (opened.push(text), null));
  const res = await client.callTool({ name: "open_draft", arguments: { text: "a\nb" } });
  assert.equal(res.isError, undefined);
  assert.deepEqual(res.content, [{ type: "text", text: "Opened in Xed as an unsaved draft (2 lines)." }]);
  assert.deepEqual(opened, ["a\nb"]);
});

test("empty text or an extra argument never reaches the editor", async () => {
  let called = false;
  const client = await connect(async () => ((called = true), null));
  for (const args of [{ text: "" }, { text: "x", path: "/etc/passwd" }]) {
    const res = await client.callTool({ name: "open_draft", arguments: args });
    assert.equal(res.isError, true, JSON.stringify(args));
  }
  assert.equal(called, false);
});

test("an editor failure comes back as a tool error with its message", async () => {
  const client = await connect(async () => "xed exited 1: cannot open display");
  const res = await client.callTool({ name: "open_draft", arguments: { text: "x" } });
  assert.equal(res.isError, true);
  assert.deepEqual(res.content, [{ type: "text", text: "xed exited 1: cannot open display" }]);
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

test("serves open_draft over stdio to an SDK client", async () => {
  const { editor, out } = fakeEditor("cat > OUT");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, XED_DRAFT_EDITOR: editor, XDG_STATE_HOME: join(dirname(editor), "state") } as Record<string, string>,
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ["open_draft"]);
    const ok = await client.callTool({ name: "open_draft", arguments: { text: "a\nb" } });
    assert.equal(ok.isError, undefined);
    assert.equal(await waitFor(out), "a\nb");
    const bad = await client.callTool({ name: "open_draft", arguments: { text: "" } });
    assert.equal(bad.isError, true);
  } finally {
    await client.close();
  }
});

test("the server's dependency pins equal the root versions these tests resolve", () => {
  const read = (rel: string): Record<string, Record<string, string>> => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
  const root = read("../../package.json")["devDependencies"] ?? {};
  const server = read("../../runtime/mcps/xed-draft/package.json")["dependencies"] ?? {};
  assert.deepEqual(Object.fromEntries(Object.keys(server).map((k) => [k, root[k]])), server);
});
