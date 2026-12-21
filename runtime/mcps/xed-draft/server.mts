// xed-draft: opens text in Xed as a new, unsaved document, so the agent hands
// the user long text (commands, message drafts) in an editor instead of the
// terminal. The text goes to `xed -` on stdin: nothing is written to disk
// unless the user saves it.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, truncateSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

import { failure, text } from "../lib/result.mts";
import { serve } from "../lib/serve.mts";

const SETTLE_MS = 1500;
const LOG_CAP = 1024 * 1024;
const MAX_TEXT = 4 * 1024 * 1024;

export interface Deps {
  editor: string;
  logPath: string;
}

function defaults(): Deps {
  const state = process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state");
  return { editor: "/run/current-system/sw/bin/xed", logPath: join(state, "xed-draft", "xed.log") };
}

/** The log as an append-mode fd, emptied first once it passes LOG_CAP. */
function openLog(path: string): { fd: number; offset: number } {
  mkdirSync(dirname(path), { recursive: true });
  let size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  if (size > LOG_CAP) {
    truncateSync(path, 0);
    size = 0;
  }
  return { fd: openSync(path, "a"), offset: size };
}

function logSince(path: string, offset: number): string {
  try {
    return readFileSync(path).subarray(offset).toString("utf8").trim().slice(-2000);
  } catch {
    return "";
  }
}

/**
 * Starts the editor with `body` on stdin; resolves with an error message, or
 * null on success. When an Xed instance is already running, `xed -` hands the
 * text to it and exits; otherwise this child becomes that instance and stays
 * up, so the call never waits for exit: only a failure to start, or a non-zero
 * exit within the settle window, is reported.
 *
 * The editor's stderr goes to a log file, not a pipe: once this child is the
 * long-lived instance, a pipe would close under it when this server exits, and
 * its next GTK warning would kill it with SIGPIPE, unsaved draft and all.
 */
export async function openDraft(body: string, opts: Deps & { settleMs?: number }): Promise<string | null> {
  let log: { fd: number; offset: number } | undefined;
  try {
    log = openLog(opts.logPath);
  } catch {
    // No log (read-only state dir, full disk): still open the draft.
  }
  const child = spawn(opts.editor, ["-"], { detached: true, stdio: ["pipe", "ignore", log?.fd ?? "ignore"] });
  if (log) closeSync(log.fd);
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  // A failed start or an early exit is reported through `exited`, not these.
  exited.catch(() => {});
  child.stdin?.on("error", () => {});
  child.stdin?.end(body);
  const settled = await Promise.race([exited, sleep(opts.settleMs ?? SETTLE_MS, null)]).catch((e: Error) => e);
  child.unref();
  if (settled === null) return null;
  if (settled instanceof Error) return `could not start ${opts.editor}: ${settled.message}`;
  const [code, signal] = settled;
  if (code === 0) return null;
  const why = log ? logSince(opts.logPath, log.offset) : "";
  return `${opts.editor} exited ${code ?? signal}${why ? `: ${why}` : ""}`;
}

export function createServer(deps: Deps = defaults()): McpServer {
  const server = new McpServer({ name: "xed-draft", version: "2.0.0" });
  server.registerTool(
    "open_draft",
    {
      description:
        "Open text in the user's Xed editor as a new unsaved document (nothing is saved to disk). Use it to hand the user " +
        "long text: commands to run or paste, message or email drafts, and any other text over about 20 lines. " +
        "Also keep that text in the chat reply.",
      inputSchema: z.strictObject({ text: z.string().min(1).max(MAX_TEXT).describe("The full text to open.") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ text: body }) => {
      const err = await openDraft(body, deps);
      if (err !== null) return failure(err);
      return text(`Opened in Xed as an unsaved draft (${body.split("\n").length} lines).`);
    },
  );
  return server;
}

if (import.meta.main) serve(() => createServer());
