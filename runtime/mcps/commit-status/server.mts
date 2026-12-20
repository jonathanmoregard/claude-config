// artl_verdict MCP server. The advisor opens a review on a commit the server
// itself diffs, and submits its verdict against that ticket; the smoke-tester
// opens a smoke test on a commit the server itself exports, and submits PASS
// or FAIL. The artl-record hook witnesses the calls; nothing here writes a
// record.
//
// Registered by nixos-config as `artl_verdict`, so the tools are
// mcp__artl_verdict__{open_review,submit_verdict,open_smoke,submit_smoke_verdict}.
// One process serves a session and its subagents, so tickets live in memory.
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as z from "zod/v4";

import { exportCommit } from "./lib/export.mts";
import {
  commitOf, defaultBase, defaultScope, git, GitSandboxUnavailable, originUrl, toplevel, type GitScope,
} from "./lib/git.mts";
import { statePaths, type StatePaths } from "./lib/paths.mts";
import { TTL_MS } from "./lib/publish.mts";
import {
  SHA, SmokeVerdict, type OpenReviewResult, type OpenSmokeResult, type SmokeTicket, type SubmitResult,
  type SubmitSmokeResult, type Ticket,
} from "./lib/ticket.mts";
import { verdictSchema } from "./lib/verdict.mts";

/** About 50k tokens of diff, leaving the advisor room to read around it (claude-advise MAX_DIFF_CHARS). */
export const MAX_DIFF_CHARS = 200_000;
const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--submodule=log", "--ignore-submodules=none"] as const;
/** git's top-level flag that reads .gitattributes from `sha`'s tree, not from the worktree. */
const attrSource = (sha: string) => [`--attr-source=${sha}`] as const;
/** git's --submodule=log header for a pin whose commits the local clone lacks. */
const ABSENT_SUBMODULE = /^Submodule (\S+) .*\(commits not present\)$/gm;
const ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

export interface ServerOptions {
  readonly paths?: StatePaths;
  readonly schemaPath?: string;
  /** The only parts of $HOME, /tmp and /run git's namespace shows; a top outside them is refused. Default ~/Repos, ~/worktrees. */
  readonly roots?: readonly string[];
  /** The PATH bwrap and git are found on. Default: the server's PATH. */
  readonly path?: string;
}

interface Context {
  readonly paths: StatePaths;
  readonly scope: GitScope;
}

class Refusal extends Error {}

function text(body: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(body) }] };
}

function refusal(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/** A Refusal, or git's sandbox unavailable, becomes an isError result the caller can act on; anything else is a server fault. */
async function refusing<T>(body: () => Promise<T>) {
  try {
    return text(await body());
  } catch (err) {
    if (err instanceof Refusal || err instanceof GitSandboxUnavailable) return refusal(err.message);
    throw err;
  }
}

/**
 * Removes the entries of `dir` last modified longer ago than the records'
 * TTL. This server is their only writer, and nothing else removes them: the
 * agent can neither write nor delete under the state directory.
 */
function prune(dir: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  const cutoff = Date.now() - TTL_MS;
  for (const name of names) {
    const path = join(dir, name);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st && st.mtimeMs < cutoff) rmSync(path, { recursive: true, force: true });
  }
}

/** Content-addressed and read-only: the same diff always lands at the same path, never rewritten. */
function storeDiff(paths: StatePaths, digest: string, diff: Buffer): string {
  prune(paths.diffs);
  const path = join(paths.diffs, `${digest}.diff`);
  if (existsSync(path)) return path;
  mkdirSync(paths.diffs, { recursive: true, mode: 0o700 });
  const partial = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(partial, diff, { mode: 0o600 });
  chmodSync(partial, 0o444);
  renameSync(partial, path);
  return path;
}

async function worktreeTop(scope: GitScope, requested: string): Promise<string> {
  const top = await toplevel(scope, requested);
  if (!top) {
    throw new Refusal(`${requested} is not the top of a Git worktree under ${scope.roots.join(" or ")}; `
      + "pass the checkout's toplevel");
  }
  return top;
}

async function baseOf(scope: GitScope, top: string, sha: string): Promise<string> {
  const base = await defaultBase(scope, top, sha);
  if (!base) {
    throw new Refusal(`cannot tell where ${sha.slice(0, 12)} leaves origin's default branch in ${top}: `
      + "none of origin/HEAD, origin/main, origin/master is a common ancestor; fetch origin and retry");
  }
  return base;
}

/** base..sha, written to the diff store; refused when a submodule pin's commits are missing. */
async function storedDiff({ paths, scope }: Context, top: string, base: string, sha: string) {
  const res = await git(scope, top, [...attrSource(sha), "diff", ...DIFF_FLAGS, base, sha]);
  if (res.code !== 0) throw new Refusal(`git diff ${base.slice(0, 12)}..${sha.slice(0, 12)} failed in ${top} with exit code ${res.code}`);
  const diffText = res.stdout.toString("utf8");
  const absent = [...diffText.matchAll(ABSENT_SUBMODULE)].map((m) => m[1]);
  if (absent.length > 0) {
    throw new Refusal(`this checkout lacks the commits of submodule(s) ${absent.join(", ")}, so the review would `
      + "see a pin move as two bare ids; run `git submodule update --init` and open it again");
  }
  const digest = createHash("sha256").update(res.stdout).digest("hex");
  return { digest, path: storeDiff(paths, digest, res.stdout), bytes: res.stdout.length, chars: diffText.length };
}

async function openReview(ctx: Context, requested: string): Promise<OpenReviewResult> {
  const { scope } = ctx;
  const top = await worktreeTop(scope, requested);
  const sha = await commitOf(scope, top, "HEAD");
  if (!sha) throw new Refusal(`${top} has no HEAD commit`);
  const base = await baseOf(scope, top, sha);
  const diff = await storedDiff(ctx, top, base, sha);
  const ticket: Ticket = {
    nonce: randomUUID(), top, sha, base, diff_sha256: diff.digest, diff_path: diff.path,
    diff_bytes: diff.bytes, oversize: diff.chars > MAX_DIFF_CHARS, origin_url: await originUrl(scope, top),
  };
  if (!ticket.oversize) return { ticket };
  const stat = await git(scope, top, [...attrSource(sha), "diff", "--stat=200", "--summary", ...DIFF_FLAGS, base, sha]);
  return { ticket, summary: stat.stdout.toString("utf8") };
}

async function openSmoke(ctx: Context, requested: string, requestedSha: string): Promise<OpenSmokeResult> {
  const { paths, scope } = ctx;
  const top = await worktreeTop(scope, requested);
  const sha = await commitOf(scope, top, requestedSha);
  if (sha !== requestedSha) throw new Refusal(`${requestedSha} is not a commit in ${top}`);
  const base = await baseOf(scope, top, sha);
  const diff = await storedDiff(ctx, top, base, sha);
  const nonce = randomUUID();
  prune(paths.smoke);
  const treePath = join(paths.smoke, nonce, "tree");
  await exportCommit(scope, top, sha, treePath);
  return {
    ticket: {
      nonce, kind: "smoke", top, sha, base, origin_url: await originUrl(scope, top), tree_path: treePath,
      diff_path: diff.path, diff_sha256: diff.digest,
    },
  };
}

export function createServer(options: ServerOptions = {}): McpServer {
  const paths = options.paths ?? statePaths();
  const defaults = defaultScope();
  const scope: GitScope = { roots: options.roots ?? defaults.roots, path: options.path ?? defaults.path };
  const ctx: Context = { paths, scope };
  const verdict = verdictSchema(options.schemaPath);
  const reviews = new Map<string, Ticket>();
  const smokes = new Map<string, SmokeTicket>();
  const server = new McpServer({ name: "artl-verdict", version: "1.0.0" });

  server.registerTool(
    "open_review",
    {
      description: "Open a review of the commit checked out at `top`: the server diffs HEAD against its merge-base with "
        + "origin's default branch, writes that diff to `ticket.diff_path` (Read it), and returns the ticket. Review "
        + "that diff, then call submit_verdict with the ticket's nonce. An oversize diff comes with a --stat `summary`.",
      inputSchema: z.object({ top: z.string().startsWith("/").describe("Absolute path of the checkout's toplevel") }),
      annotations: ANNOTATIONS,
    },
    ({ top }) => refusing(async () => {
      const result = await openReview(ctx, top);
      reviews.set(result.ticket.nonce, result.ticket);
      return result;
    }),
  );

  server.registerTool(
    "submit_verdict",
    {
      description: "Submit your verdict on an open review. `verdict` follows verdict-schema.json and its rules: PASS has "
        + "no findings; BLOCKS has at least one BLOCKER or HIGH; PASS_WITH_FIXES has at least one finding, all MEDIUM "
        + "or LOW. Each nonce takes one accepted verdict.",
      inputSchema: z.object({ nonce: z.string().describe("The nonce from your open_review ticket"), verdict }),
      annotations: ANNOTATIONS,
    },
    ({ nonce, verdict: v }) => refusing(async (): Promise<SubmitResult> => {
      const ticket = reviews.get(nonce);
      if (!ticket) throw new Refusal(`unknown or already used nonce ${nonce}; call open_review for a fresh ticket`);
      reviews.delete(nonce);
      // Re-checked here, so a stale verdict is an error the advisor sees, not a record that silently goes missing.
      const head = await commitOf(scope, ticket.top, "HEAD");
      if (head !== ticket.sha) {
        throw new Refusal(`HEAD moved since open_review (${ticket.sha.slice(0, 12)} -> ${head?.slice(0, 12) ?? "none"}) `
          + `in ${ticket.top}; open a new review`);
      }
      return { accepted: true, ticket, verdict: v };
    }),
  );

  server.registerTool(
    "open_smoke",
    {
      description: "Open a smoke test of commit `sha` in the repository at `top`. The server exports that commit's "
        + "tree to `ticket.tree_path` (no checkout: boot the VM from it) and writes its diff against origin's "
        + "default branch to `ticket.diff_path`. Finish with submit_smoke_verdict and the ticket's nonce.",
      inputSchema: z.object({
        top: z.string().startsWith("/").describe("Absolute path of the repository's toplevel"),
        sha: SHA.describe("Full commit sha to smoke test"),
      }),
      annotations: ANNOTATIONS,
    },
    ({ top, sha }) => refusing(async () => {
      const result = await openSmoke(ctx, top, sha);
      smokes.set(result.ticket.nonce, result.ticket);
      return result;
    }),
  );

  server.registerTool(
    "submit_smoke_verdict",
    {
      description: "Submit the smoke verdict for an open_smoke ticket: PASS or FAIL, a summary of at most 140 "
        + "characters (it becomes the commit status), and on FAIL the instructions for what the coding agent "
        + "should fix (null on PASS). Each nonce takes one verdict.",
      inputSchema: SmokeVerdict.extend({ nonce: z.string().describe("The nonce from your open_smoke ticket") })
        .refine((v) => v.verdict === "PASS" || (v.instructions ?? "").trim() !== "", {
          message: "a FAIL verdict needs instructions for what to improve", path: ["instructions"],
        }),
      annotations: ANNOTATIONS,
    },
    ({ nonce, verdict: v, summary, instructions }) => refusing(async (): Promise<SubmitSmokeResult> => {
      const ticket = smokes.get(nonce);
      if (!ticket) throw new Refusal(`unknown or already used nonce ${nonce}; call open_smoke for a fresh ticket`);
      smokes.delete(nonce);
      // The tester brought the VM down before submitting, so nothing runs from the export any more.
      rmSync(join(paths.smoke, ticket.nonce), { recursive: true, force: true });
      return { accepted: true, ticket, verdict: { verdict: v, summary, instructions } };
    }),
  );

  return server;
}

if (import.meta.main) serveStdio(() => createServer());
