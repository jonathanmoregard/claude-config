// artl_verdict MCP server: the advisor opens a review on a commit the server
// itself diffs, and submits its verdict against that ticket. The artl-record
// hook witnesses both calls; nothing here writes a record.
//
// Registered by nixos-config as `artl_verdict`, so the tools are
// mcp__artl_verdict__open_review and mcp__artl_verdict__submit_verdict. One
// process serves a session and its subagents, so tickets live in memory.
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as z from "zod/v4";

import { commitOf, defaultBase, git, originUrl, toplevel } from "./lib/git.mts";
import { statePaths, type StatePaths } from "./lib/paths.mts";
import type { OpenReviewResult, SubmitResult, Ticket } from "./lib/ticket.mts";
import { verdictSchema } from "./lib/verdict.mts";

/** About 50k tokens of diff, leaving the advisor room to read around it (claude-advise MAX_DIFF_CHARS). */
export const MAX_DIFF_CHARS = 200_000;
const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--submodule=log", "--ignore-submodules=none"] as const;
/** git's --submodule=log header for a pin whose commits the local clone lacks. */
const ABSENT_SUBMODULE = /^Submodule (\S+) .*\(commits not present\)$/gm;

export interface ServerOptions {
  readonly paths?: StatePaths;
  readonly schemaPath?: string;
}

class Refusal extends Error {}

function text(body: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(body) }] };
}

function refusal(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

async function diffOf(top: string, base: string, sha: string): Promise<Buffer> {
  const res = await git(top, ["diff", ...DIFF_FLAGS, base, sha]);
  if (res.code !== 0) throw new Refusal(`git diff ${base.slice(0, 12)}..${sha.slice(0, 12)} failed in ${top}: ${res.stderr.trim()}`);
  return res.stdout;
}

/** Content-addressed and read-only: the same diff always lands at the same path, never rewritten. */
function storeDiff(paths: StatePaths, digest: string, diff: Buffer): string {
  const path = join(paths.diffs, `${digest}.diff`);
  if (existsSync(path)) return path;
  mkdirSync(paths.diffs, { recursive: true, mode: 0o700 });
  const partial = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(partial, diff, { mode: 0o600 });
  chmodSync(partial, 0o444);
  renameSync(partial, path);
  return path;
}

async function openReview(paths: StatePaths, requested: string): Promise<OpenReviewResult> {
  const top = await toplevel(requested);
  if (!top) throw new Refusal(`${requested} is not the top of a Git worktree; pass the checkout's toplevel`);
  const sha = await commitOf(top, "HEAD");
  if (!sha) throw new Refusal(`${top} has no HEAD commit`);
  const base = await defaultBase(top, sha);
  if (!base) {
    throw new Refusal(`cannot tell where ${sha.slice(0, 12)} leaves origin's default branch in ${top}: `
      + "none of origin/HEAD, origin/main, origin/master is a common ancestor; fetch origin and retry");
  }
  const diff = await diffOf(top, base, sha);
  const diffText = diff.toString("utf8");
  const absent = [...diffText.matchAll(ABSENT_SUBMODULE)].map((m) => m[1]);
  if (absent.length > 0) {
    throw new Refusal(`this checkout lacks the commits of submodule(s) ${absent.join(", ")}, so the review would `
      + "see a pin move as two bare ids; run `git submodule update --init` and open the review again");
  }
  const digest = createHash("sha256").update(diff).digest("hex");
  const ticket: Ticket = {
    nonce: randomUUID(), top, sha, base, diff_sha256: digest, diff_path: storeDiff(paths, digest, diff),
    diff_bytes: diff.length, oversize: diffText.length > MAX_DIFF_CHARS, origin_url: await originUrl(top),
  };
  if (!ticket.oversize) return { ticket };
  const stat = await git(top, ["diff", "--stat=200", "--summary", ...DIFF_FLAGS, base, sha]);
  return { ticket, summary: stat.stdout.toString("utf8") };
}

export function createServer(options: ServerOptions = {}): McpServer {
  const paths = options.paths ?? statePaths();
  const verdict = verdictSchema(options.schemaPath);
  const tickets = new Map<string, Ticket>();
  const server = new McpServer({ name: "artl-verdict", version: "1.0.0" });

  server.registerTool(
    "open_review",
    {
      description: "Open a review of the commit checked out at `top`: the server diffs HEAD against its merge-base with "
        + "origin's default branch, writes that diff to `ticket.diff_path` (Read it), and returns the ticket. Review "
        + "that diff, then call submit_verdict with the ticket's nonce. An oversize diff comes with a --stat `summary`.",
      inputSchema: z.object({ top: z.string().startsWith("/").describe("Absolute path of the checkout's toplevel") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ top }) => {
      try {
        const result = await openReview(paths, top);
        tickets.set(result.ticket.nonce, result.ticket);
        return text(result);
      } catch (err) {
        if (err instanceof Refusal) return refusal(err.message);
        throw err;
      }
    },
  );

  server.registerTool(
    "submit_verdict",
    {
      description: "Submit your verdict on an open review. `verdict` follows verdict-schema.json and its rules: PASS has "
        + "no findings; BLOCKS has at least one BLOCKER or HIGH; PASS_WITH_FIXES has at least one finding, all MEDIUM "
        + "or LOW. Each nonce takes one accepted verdict.",
      inputSchema: z.object({ nonce: z.string().describe("The nonce from your open_review ticket"), verdict }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ nonce, verdict }) => {
      const ticket = tickets.get(nonce);
      if (!ticket) return refusal(`unknown or already used nonce ${nonce}; call open_review for a fresh ticket`);
      // Re-checked here, so a stale verdict is an error the advisor sees, not a record that silently goes missing.
      const head = await commitOf(ticket.top, "HEAD");
      if (head !== ticket.sha) {
        tickets.delete(nonce);
        return refusal(`HEAD moved since open_review (${ticket.sha.slice(0, 12)} -> ${head?.slice(0, 12) ?? "none"}) `
          + `in ${ticket.top}; open a new review`);
      }
      tickets.delete(nonce);
      const result: SubmitResult = { accepted: true, ticket, verdict };
      return text(result);
    },
  );

  return server;
}

if (import.meta.main) serveStdio(() => createServer());
