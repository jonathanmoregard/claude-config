// xed-draft: an MCP stdio server that opens text in Xed as a new, unsaved
// document, so the agent hands the user long text (commands, message drafts)
// in an editor instead of the terminal.
//
// One tool, open_draft({text}). The text goes to `xed -` on stdin, which Xed
// loads as an "Untitled" buffer: nothing is written to disk unless the user
// saves it. When an Xed instance is already running, `xed -` hands the text to
// it and exits; otherwise this process becomes the instance and stays up. So
// the call never waits for exit: it reports a failure only when xed cannot be
// started, or exits non-zero within SETTLE_MS. Xed's own stderr (GTK warnings,
// never the text) goes to $XDG_STATE_HOME/xed-draft/xed.log.
//
// XED_DRAFT_EDITOR overrides the editor binary (tests point it at a fake).
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { spawn } from "node:child_process";
import {
  closeSync, mkdirSync, openSync, readFileSync, statSync, truncateSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as z from "zod/v4";

const EDITOR = process.env["XED_DRAFT_EDITOR"] ?? "/run/current-system/sw/bin/xed";
const SETTLE_MS = 1500;
const LOG_CAP = 1024 * 1024;
const MAX_TEXT = 4 * 1024 * 1024;

/** Where the editor's stderr goes: a file, never a pipe to this process. */
export function defaultLogPath(): string {
  const state = process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state");
  return join(state, "xed-draft", "xed.log");
}

/** The log as an append-mode fd, emptied first once it passes LOG_CAP. */
function openLog(path: string): { fd: number; offset: number } {
  mkdirSync(dirname(path), { recursive: true });
  let size = 0;
  try { size = statSync(path).size; } catch { /* not there yet */ }
  if (size > LOG_CAP) { truncateSync(path, 0); size = 0; }
  return { fd: openSync(path, "a"), offset: size };
}

/** What the editor wrote to the log since `offset`, trimmed to the last 2000 characters. */
function logSince(path: string, offset: number): string {
  try {
    return readFileSync(path).subarray(offset).toString("utf8").trim().slice(-2000);
  } catch {
    return "";
  }
}

/**
 * Start the editor with `text` on stdin; resolve with an error message, or null on success.
 *
 * The editor's stderr goes to a log file, not a pipe: when this spawn becomes
 * the long-lived primary Xed instance, a pipe would close under it (after the
 * settle window, or when this server exits), and its next GTK warning would
 * kill it with SIGPIPE, taking the unsaved draft with it.
 */
export function openDraft(
  text: string, editor: string = EDITOR, settleMs: number = SETTLE_MS, logPath: string = defaultLogPath(),
): Promise<string | null> {
  return new Promise((resolve) => {
    // No log (read-only state dir, full disk): still open the draft, with
    // stderr discarded; a failure then reports only the exit status.
    let log: { fd: number; offset: number } | null = null;
    try { log = openLog(logPath); } catch { /* fall back to "ignore" */ }
    let done = false;
    const finish = (err: string | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.unref();
      resolve(err);
    };
    const child = spawn(editor, ["-"], { detached: true, stdio: ["pipe", "ignore", log?.fd ?? "ignore"] });
    if (log) closeSync(log.fd); // the child holds its own copy
    const timer = setTimeout(() => finish(null), settleMs);
    child.on("error", (e) => finish(`could not start ${editor}: ${e.message}`));
    child.on("exit", (code, signal) => {
      if (code === 0) { finish(null); return; }
      const why = log ? logSince(logPath, log.offset) : "";
      finish(`${editor} exited ${code ?? signal}${why ? `: ${why}` : ""}`);
    });
    child.stdin?.on("error", () => { /* reported through exit/error */ });
    child.stdin?.end(text, "utf8");
  });
}

export type Open = (text: string) => Promise<string | null>;

export function createServer(open: Open = (text) => openDraft(text)): McpServer {
  const server = new McpServer({ name: "xed-draft", version: "2.0.0" });
  server.registerTool(
    "open_draft",
    {
      description: "Open text in the user's Xed editor as a new unsaved document (nothing is saved to disk). "
        + "Use it to hand the user long text: commands to run or paste, message or email drafts, "
        + "and any other text over about 20 lines. Also keep that text in the chat reply.",
      inputSchema: z.strictObject({ text: z.string().min(1).max(MAX_TEXT).describe("The full text to open.") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ text }) => {
      const err = await open(text);
      if (err !== null) return { isError: true, content: [{ type: "text", text: err }] };
      const lines = text.split("\n").length;
      return { content: [{ type: "text", text: `Opened in Xed as an unsaved draft (${lines} lines).` }] };
    },
  );
  return server;
}

if (import.meta.main) serveStdio(() => createServer());
