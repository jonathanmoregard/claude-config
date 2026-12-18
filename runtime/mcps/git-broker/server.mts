// git-broker: structured `git` and `github` tools over stdio MCP. Neither
// accepts shell text or raw argv. Git runs inside a broker-owned bubblewrap
// boundary; GitHub operations use a closed set of host-side gh and wait-for
// commands.
import { McpServer, SdkError, SdkErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { constants } from "node:os";
import { PassThrough } from "node:stream";
import * as z from "zod/v4";

import { MAX_TIMEOUT_MS } from "./policy.mts";
import { pyErrText } from "./py.mts";
import { GIT_OPERATION_FIELDS, GIT_OPERATIONS, GITHUB_OPERATIONS } from "./requests.mts";
import { defaultDeps, type Deps, type ToolResult, toolGit, toolGithub } from "./tools.mts";
import { WatchRegistry } from "./watch.mts";

export const SERVER_INFO = { name: "git-broker", version: "1.2.0" } as const;

const DRAIN_MS = 30_000;

function operationGuide(): string {
  return Object.entries(GIT_OPERATION_FIELDS)
    .map(([op, fields]) => `- ${op}: ${[...fields].sort().join(", ") || "(no extra fields)"}`)
    .join("\n");
}

export const GIT_DESCRIPTION = "Runs one policy-approved Git operation in a validated repository. "
  + "The tool accepts structured fields only, never shell text or raw argv. "
  + "Every call takes repo_path, operation and optional timeout; each operation "
  + "accepts only the extra fields listed for it:\n"
  + operationGuide()
  + "\nNotes: clone's repo_path is the new checkout directory. push and pull "
  + "act on the current branch and record no upstream. "
  + "stash action: push|pop|apply|drop|list|show (index = stash@{n}). "
  + "rebase/merge/cherry_pick/revert action: start|continue|abort (and skip "
  + "except for merge); resolve conflicts by editing files, add, then "
  + "action=continue. worktree_add create defaults true; detach conflicts "
  + "with branch/create. switch create, force_create and detach are exclusive. "
  + "restore stores tracked changes before replacing paths; side selects ours "
  + "or theirs for unmerged paths. branch action: delete|rename. "
  + "merge ff_mode: default|ff_only|no_ff. reset mode: soft|mixed (no hard).";

export const GITHUB_DESCRIPTION = "Runs one closed, policy-approved GitHub operation for the repository "
  + "derived from the checkout's validated origin fetch URL. Calls take "
  + "repo_path, operation and optional timeout. Extra fields by operation: "
  + "watch: kind, number, timeout_s; update_branch: number; rerun: run_id, "
  + "failed_only; repo_settings: kind, branch, ruleset_id. No caller URL, "
  + "endpoint, method, header, jq expression, or raw flag is accepted.";

const str = z.string();
const bool = z.boolean();
const int = z.number().int();

export const GIT_INPUT = z.strictObject({
  repo_path: str.describe("Absolute path to the selected Git worktree (for clone: the new checkout directory)"),
  operation: z.enum(GIT_OPERATIONS as [string, ...string[]]),
  paths: z.array(str).describe("Relative paths for add, unstage, untrack, restore or diff").optional(),
  all: bool.optional(),
  message: str.optional(),
  amend: bool.optional(),
  remote: str.optional(),
  branch: str.optional(),
  create: bool.optional(),
  force_create: bool.optional(),
  detach: bool.optional(),
  start_point: str.optional(),
  worktree_path: str.optional(),
  action: str.optional(),
  new_branch: str.optional(),
  force: bool.optional(),
  source: str.optional(),
  side: z.enum(["ours", "theirs"]).optional(),
  index: int.min(0).optional(),
  include_untracked: bool.optional(),
  mode: z.enum(["soft", "mixed"]).optional(),
  target: str.optional(),
  onto: str.optional(),
  ref: str.optional(),
  ff_mode: z.enum(["default", "ff_only", "no_ff"]).optional(),
  commits: z.array(str).optional(),
  name: str.optional(),
  url: str.optional(),
  staged: bool.optional(),
  max_count: int.min(1).max(200).optional(),
  timeout: int.min(1).max(MAX_TIMEOUT_MS).describe("Milliseconds (not seconds); default 120000").optional(),
});

export const GITHUB_INPUT = z.strictObject({
  repo_path: str,
  operation: z.enum(GITHUB_OPERATIONS as [string, ...string[]]),
  timeout: int.min(1).max(MAX_TIMEOUT_MS).optional(),
  kind: z.enum(["pr", "run", "rulesets", "branch_protection", "branch_rules"]).optional(),
  number: int.min(1).max(10 ** 12).optional(),
  timeout_s: int.min(60).max(21600).optional(),
  run_id: int.min(1).max(10 ** 12).optional(),
  failed_only: bool.optional(),
  branch: str.optional(),
  ruleset_id: int.min(1).optional(),
});

/**
 * The request's signal, minus aborts from the connection closing: a client
 * that hangs up has not cancelled, and a Git operation killed halfway is no
 * rollback. Only an explicit `notifications/cancelled` stops Git.
 */
function cancellationOf(ctx: ServerContext): AbortSignal {
  const controller = new AbortController();
  const source = ctx.mcpReq.signal;
  const forward = (): void => {
    const reason: unknown = source.reason;
    if (reason instanceof SdkError && reason.code === SdkErrorCode.ConnectionClosed) return;
    controller.abort(reason);
  };
  if (source.aborted) forward();
  else source.addEventListener("abort", forward, { once: true });
  return controller.signal;
}

type Tool = (args: unknown, deps: Deps, signal?: AbortSignal) => Promise<ToolResult>;

/** Tracks tool calls in flight, so stdin EOF can wait for their responses. */
export class InFlight {
  readonly #calls = new Set<Promise<unknown>>();

  track<T>(call: Promise<T>): Promise<T> {
    this.#calls.add(call);
    void call.finally(() => this.#calls.delete(call)).catch(() => {});
    return call;
  }

  async drain(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.#calls.size > 0 && Date.now() < deadline) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...this.#calls]),
        new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); }),
      ]);
      clearTimeout(timer);
    }
  }
}

export function createServer(deps: Deps, inflight: InFlight = new InFlight()): McpServer {
  const server = new McpServer(SERVER_INFO, { capabilities: { tools: { listChanged: false } } });
  const handle = (tool: Tool) => async (args: unknown, ctx: ServerContext) => inflight.track((async () => {
    let result: ToolResult;
    try {
      result = await tool(args, deps, cancellationOf(ctx));
    } catch (exc) {
      result = { text: `ERROR: ${pyErrText(exc)}`, isError: true };
    }
    return {
      content: [{ type: "text" as const, text: result.text }],
      ...(result.isError ? { isError: true } : {}),
    };
  })());
  server.registerTool("git", { description: GIT_DESCRIPTION, inputSchema: GIT_INPUT }, handle(toolGit));
  server.registerTool("github", { description: GITHUB_DESCRIPTION, inputSchema: GITHUB_INPUT }, handle(toolGithub));
  return server;
}

/**
 * Serve stdio. On stdin EOF, calls already running still get their
 * responses (up to DRAIN_MS); the transport sees EOF only afterwards. Exit
 * on EOF or a signal stops every live watcher and records why in its status
 * file.
 */
function main(): void {
  const registry = new WatchRegistry();
  const deps = defaultDeps(registry);
  const inflight = new InFlight();
  const input = new PassThrough();
  process.stdin.pipe(input, { end: false });
  let stopping = false;
  const stop = async (code: number): Promise<never> => {
    if (!stopping) {
      stopping = true;
      try {
        await registry.shutdown();
      } catch (exc) {
        process.stderr.write(`[git-broker] watch shutdown failed: ${pyErrText(exc)}\n`);
      }
    }
    process.exit(code);
  };
  process.stdin.once("end", () => {
    void (async () => {
      await inflight.drain(DRAIN_MS);
      await new Promise((resolve) => setImmediate(resolve));
      input.end();
      await stop(0);
    })();
  });
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(sig, () => { void stop(128 + constants.signals[sig]); });
  }
  serveStdio(() => createServer(deps, inflight), {
    transport: new StdioServerTransport(input, process.stdout),
    onerror: (err) => process.stderr.write(`[git-broker] ${err.message}\n`),
  });
}

if (import.meta.main) main();
