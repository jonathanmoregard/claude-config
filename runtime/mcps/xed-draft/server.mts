// xed-draft: an MCP stdio server that opens text in Xed as a new, unsaved
// document, so the agent hands the user long text (commands, message drafts)
// in an editor instead of the terminal.
//
// usage: /etc/profiles/per-user/jonathan/bin/node server.mts
//
// One tool, open_draft({text}). The text goes to `xed -` on stdin, which Xed
// loads as an "Untitled" buffer: nothing is written to disk unless the user
// saves it. When an Xed instance is already running, `xed -` hands the text to
// it and exits; otherwise this process becomes the instance and stays up. So
// the call never waits for exit: it reports a failure only when xed cannot be
// started, or exits non-zero within SETTLE_MS.
//
// XED_DRAFT_EDITOR overrides the editor binary (tests point it at a fake).
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { readFileSync, realpathSync } from "node:fs";

const EDITOR = process.env["XED_DRAFT_EDITOR"] ?? "/run/current-system/sw/bin/xed";
const SETTLE_MS = 1500;
const MAX_TEXT = 4 * 1024 * 1024;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Id = string | number | null;
interface Request { jsonrpc: "2.0"; id?: Id; method: string; params?: { [k: string]: Json } }
interface ToolResult { content: Array<{ type: "text"; text: string }>; isError?: boolean }

// The tool's name, description and schema live in tool.json. The e2e stub
// serves a copy (tests/agent-e2e/_lib/xed_draft_tool.json); the unit test
// fails if the two differ.
const TOOL = JSON.parse(readFileSync(new URL("./tool.json", import.meta.url), "utf8")) as { name: string } & Json;

/** Start the editor with `text` on stdin; resolve with an error message, or null on success. */
export function openDraft(text: string, editor: string = EDITOR, settleMs: number = SETTLE_MS): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    let stderr = "";
    const finish = (err: string | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stderr?.removeAllListeners();
      child.stderr?.destroy();
      child.unref();
      resolve(err);
    };
    const child = spawn(editor, ["-"], { detached: true, stdio: ["pipe", "ignore", "pipe"] });
    const timer = setTimeout(() => finish(null), settleMs);
    child.stderr?.on("data", (b: Buffer) => { if (stderr.length < 4000) stderr += b.toString("utf8"); });
    child.on("error", (e) => finish(`could not start ${editor}: ${e.message}`));
    // "close", not "exit": "exit" can fire before stderr is drained, losing the reason.
    child.on("close", (code, signal) => {
      if (code === 0) finish(null);
      else finish(`${editor} exited ${code ?? signal}${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
    });
    child.stdin?.on("error", () => { /* reported through exit/error */ });
    child.stdin?.end(text, "utf8");
  });
}

async function callTool(name: unknown, args: unknown): Promise<ToolResult> {
  const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
  if (name !== TOOL.name) return fail(`unknown tool: ${String(name)}`);
  const text = (args as { text?: unknown } | null)?.text;
  if (typeof text !== "string" || text.length === 0) return fail("text must be a non-empty string");
  if (text.length > MAX_TEXT) return fail(`text is over ${MAX_TEXT} characters`);
  const err = await openDraft(text);
  if (err !== null) return fail(err);
  const lines = text.split("\n").length;
  return { content: [{ type: "text", text: `Opened in Xed as an unsaved draft (${lines} lines).` }] };
}

export async function handle(msg: Request): Promise<Json | undefined> {
  switch (msg.method) {
    case "initialize": {
      const requested = msg.params?.["protocolVersion"];
      return {
        protocolVersion: typeof requested === "string" ? requested : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "xed-draft", version: "1.0.0" },
      };
    }
    case "ping": return {};
    case "tools/list": return { tools: [TOOL] };
    case "tools/call": {
      const p = msg.params ?? {};
      return (await callTool(p["name"], p["arguments"])) as unknown as Json;
    }
    default: return undefined;
  }
}

function send(obj: Json): void { process.stdout.write(`${JSON.stringify(obj)}\n`); }

function main(): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    let msg: Request;
    try { msg = JSON.parse(line) as Request; } catch { return; }
    if (typeof msg !== "object" || msg === null || typeof msg.method !== "string") return;
    const id = msg.id;
    void handle(msg).then((result) => {
      if (id === undefined) return; // a notification
      if (result === undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${msg.method}` } });
      else send({ jsonrpc: "2.0", id, result });
    }, (e: unknown) => {
      if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(e) } });
    });
  });
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
