// github-mux: one `github` MCP server in front of several GitHub App
// installations. The GitHub MCP server binds one token to one installation, so
// this starts one child per installation (github-app-mcp-server invocations),
// advertises the default child's tools and instructions once, and forwards
// each call to the child whose installation covers the owner the call names.
//
// Routing: `owner` / `org` arguments and positive org: user: owner: repo:
// qualifiers in a `query` name owners. An owner in `ownerChildren` selects that
// child, one in `defaultOwners` the default child; any other owner (a public
// repo elsewhere) constrains nothing. No owner selects the default child;
// owners of different children are refused, never guessed between.
//
// Security: the mux never reads, mints or sees a token; each child does that
// for itself. Only the default child's tool names are forwarded, and a child
// whose tool set differs from the default child's is fenced off, so a child
// launched without the shared --exclude-tools cannot expose a tool the others
// hide.
import { parseArgs } from "node:util";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { type CallToolResult, Server, type Tool } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";

import { loadConfig } from "../lib/config.mts";
import { failure } from "../lib/result.mts";

const START_TIMEOUT_MS = 60_000;
// The registration's own timeout; the client cancels earlier through the signal.
const CALL_TIMEOUT_MS = 600_000;
const VERSION = "2.0.0";

const Login = z.string().regex(/^[a-z0-9][a-z0-9-]*$/i, "not a GitHub login");
const Argv = z.array(z.string());

export const MuxConfig = z
  .strictObject({
    /** The child executable. */
    command: z.string().min(1),
    /** argv tail every child gets (toolsets, exclusions). */
    sharedArgs: Argv,
    /** Logins the default child's installation covers. */
    defaultOwners: z.array(Login),
    /** login -> argv placed before sharedArgs for that login's child. */
    ownerChildren: z.record(Login, Argv),
  })
  .superRefine((c, ctx) => {
    const mapped = Object.keys(c.ownerChildren).map((o) => o.toLowerCase());
    if (new Set(mapped).size !== mapped.length) {
      ctx.addIssue({ code: "custom", path: ["ownerChildren"], message: "lists an owner twice (case-insensitively)" });
    }
    const both = c.defaultOwners.filter((o) => mapped.includes(o.toLowerCase()));
    if (both.length > 0) ctx.addIssue({ code: "custom", path: ["defaultOwners"], message: `both default and mapped: ${both.join(", ")}` });
  })
  .transform((c) => ({
    ...c,
    defaultOwners: c.defaultOwners.map((o) => o.toLowerCase()),
    ownerChildren: Object.fromEntries(Object.entries(c.ownerChildren).map(([o, argv]) => [o.toLowerCase(), argv])),
  }));
export type MuxConfig = z.output<typeof MuxConfig>;

/** A child by the owner it was started for; null is the default child. */
type Owner = string | null;

export function childArgvs(c: MuxConfig): Map<Owner, string[]> {
  return new Map<Owner, string[]>([
    [null, [c.command, ...c.sharedArgs]],
    ...Object.entries(c.ownerChildren).map(([owner, argv]): [Owner, string[]] => [owner, [c.command, ...argv, ...c.sharedArgs]]),
  ]);
}

// Matched over the raw query, not a tokenisation: free text holds apostrophes,
// parentheses and quotes no tokenizer reads the way GitHub does. Left to right,
// a term is a "quoted phrase" (search text: a qualifier inside it is none) or a
// qualifier that starts a term, its value quoted or running to a space or
// parenthesis.
const QUALIFIER = /(?<phrase>"[^"]*")|(?<![\p{L}\p{N}_-])(?<negated>-?)(?<key>org|user|owner|repo):(?<value>"[^"]*"|[^\s()]+)/giu;

function namedOwners(args: Record<string, unknown>): Set<string> {
  const owners = new Set<string>();
  for (const key of ["owner", "org"]) {
    const value = args[key];
    if (typeof value === "string" && value) owners.add(value.toLowerCase());
  }
  if (typeof args["query"] !== "string") return owners;
  for (const m of args["query"].matchAll(QUALIFIER)) {
    const { negated, key, value } = m.groups!;
    if (key === undefined || value === undefined || negated) continue;
    const unquoted = value.replace(/^"+|"+$/g, "");
    const owner = key.toLowerCase() === "repo" ? unquoted.split("/")[0]! : unquoted;
    if (owner) owners.add(owner.toLowerCase());
  }
  return owners;
}

const label = (owner: Owner): string => owner ?? "default";

export function route(args: Record<string, unknown>, c: MuxConfig): { child: Owner } | { conflict: string } {
  const selected = new Map<Owner, string[]>();
  for (const owner of namedOwners(args)) {
    const child = Object.hasOwn(c.ownerChildren, owner) ? owner : c.defaultOwners.includes(owner) ? null : undefined;
    if (child !== undefined) selected.set(child, [...(selected.get(child) ?? []), owner]);
  }
  if (selected.size > 1) {
    const groups = [...selected].map(([child, owners]) => `${label(child)} installation: ${owners.sort().join(", ")}`).sort();
    return { conflict: `this call names owners served by different GitHub App installations (${groups.join("; ")}); split it into one call per owner` };
  }
  return { child: selected.keys().next().value ?? null };
}

export function toolSetMismatch(reference: readonly string[], other: readonly string[]): string | undefined {
  const missing = reference.filter((t) => !other.includes(t)).sort();
  const extra = other.filter((t) => !reference.includes(t)).sort();
  if (missing.length === 0 && extra.length === 0) return undefined;
  return `tool set differs from the default child's: missing [${missing.join(", ")}], extra [${extra.join(", ")}]`;
}

function routingInstructions(c: MuxConfig): string | undefined {
  const owners = Object.keys(c.ownerChildren).sort();
  if (owners.length === 0) return undefined;
  return `Searches reach ${owners.join(", ")} only when the query names the owner with an org:, repo:, user: or owner: ` +
    `qualifier (e.g. org:${owners[0]}); other searches run on the default installation.`;
}

interface Started {
  client: Client;
  tools: Tool[];
}

/** Spawns a child and completes its handshake; a child that has not, by `signal`, is killed. */
async function start(argv: string[], signal: AbortSignal): Promise<Started> {
  const [command, ...args] = argv;
  // No env: the SDK passes only HOME, LOGNAME, PATH, SHELL, TERM and USER.
  const transport = new StdioClientTransport({ command: command!, args });
  const client = new Client({ name: "github-mux", version: VERSION });
  // Runs before the SDK's own abort handling, which forgets the pid and gives
  // the child seconds to exit on a closed stdin that a child stuck before its
  // handshake does not read.
  const kill = (): void => {
    try {
      if (transport.pid !== null) process.kill(transport.pid, "SIGTERM");
    } catch {
      // already gone
    }
  };
  signal.addEventListener("abort", kill, { once: true });
  try {
    await client.connect(transport, { signal });
    const { tools } = await client.listTools(undefined, { signal });
    return { client, tools };
  } catch (e) {
    await client.close();
    throw e;
  } finally {
    signal.removeEventListener("abort", kill);
  }
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function refuse(code: "unknown-tool" | "conflict" | "unavailable" | "call-failed", why: string): CallToolResult {
  return failure(`github-mux: ${code}: ${why}`);
}

/**
 * Starts every child at once; the default child's start decides whether the
 * mux serves at all, the others finish in the background, so a slow or hung
 * installation delays only the calls routed to it.
 */
function startChildren(c: MuxConfig, startTimeoutMs: number) {
  const stop = new AbortController();
  const begin = (argv: string[]) => start(argv, AbortSignal.any([stop.signal, AbortSignal.timeout(startTimeoutMs)]));
  const argvs = childArgvs(c);
  const fallback = begin(argvs.get(null)!);
  const reference = fallback.then((f) => f.tools.map((t) => t.name), () => []);
  const children = new Map<Owner, Promise<Started>>([[null, fallback]]);
  for (const [owner, argv] of argvs) {
    if (owner === null) continue;
    const child = begin(argv).then(async (started) => {
      const mismatch = toolSetMismatch(await reference, started.tools.map((t) => t.name));
      if (mismatch === undefined) return started;
      await started.client.close();
      throw new Error(mismatch);
    });
    child.catch((e: unknown) => {
      if (!stop.signal.aborted) console.error(`github-mux: fencing off ${label(owner)}: ${message(e)}`);
    });
    children.set(owner, child);
  }
  return {
    fallback,
    async call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
      const r = route(args, c);
      if ("conflict" in r) return refuse("conflict", r.conflict);
      let client: Client;
      try {
        ({ client } = await children.get(r.child)!);
      } catch (e) {
        return refuse("unavailable", `${label(r.child)} installation unavailable: ${message(e)}`);
      }
      try {
        return await client.callTool({ name, arguments: args }, { signal, timeout: CALL_TIMEOUT_MS });
      } catch (e) {
        return refuse("call-failed", `${label(r.child)} installation call failed: ${message(e)}`);
      }
    },
    async close(): Promise<void> {
      stop.abort();
      await Promise.allSettled([...children.values()].map(async (child) => (await child).client.close()));
    },
  };
}

export interface Deps {
  config: MuxConfig;
  startTimeoutMs?: number;
}

/** A server instance owning its own children; resolves once the default child is up. */
export async function createServer({ config, startTimeoutMs = START_TIMEOUT_MS }: Deps): Promise<Server> {
  const children = startChildren(config, startTimeoutMs);
  let fallback: Started;
  try {
    fallback = await children.fallback;
  } catch (e) {
    await children.close();
    throw new Error(`the default child is required: ${message(e)}`);
  }
  const tools = new Map(fallback.tools.map((t) => [t.name, t]));
  const instructions = [fallback.client.getInstructions(), routingInstructions(config)].filter(Boolean).join("\n\n");
  const server = new Server({ name: "github", version: VERSION }, { capabilities: { tools: {} }, ...(instructions ? { instructions } : {}) });
  server.setRequestHandler("tools/list", () => ({ tools: fallback.tools }));
  // Children validate their own input; validating here too would only add a
  // second, possibly divergent, error message.
  server.setRequestHandler("tools/call", async ({ params }, ctx) => {
    const tool = tools.get(params.name);
    if (tool === undefined) return refuse("unknown-tool", `unknown tool ${JSON.stringify(params.name)}`);
    return server.projectCallToolResult(await children.call(params.name, params.arguments ?? {}, ctx.mcpReq.signal), tool.outputSchema);
  });
  server.onclose = () => void children.close();
  return server;
}

function main(): void {
  let config: MuxConfig;
  try {
    const { values } = parseArgs({ options: { config: { type: "string" } } });
    if (values.config === undefined) throw new Error("--config is required");
    config = loadConfig(MuxConfig, values.config);
  } catch (e) {
    console.error(`github-mux: ${message(e)}`);
    process.exit(2);
  }
  serveStdio(
    () => createServer({ config }).catch((e: unknown) => {
      console.error(`github-mux: ${message(e)}; exiting`);
      process.exit(1);
    }),
    { onerror: (e) => console.error(e) },
  );
}

if (import.meta.main) main();
