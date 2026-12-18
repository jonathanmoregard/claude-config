// github-mux: one `github` MCP server in front of several GitHub App installations.
//
// The GitHub MCP server binds one token to one App installation, so reaching
// both the personal account and an organisation used to mean registering the
// same server twice, which put every tool name and the server instructions in
// each session twice. This server spawns one child per installation (the
// existing github-app-mcp-server wrapper invocations), advertises the default
// child's tool list and instructions once, and forwards each tool call to the
// child that owns the repository named in its arguments.
//
// Routing, per call:
//   * `owner` / `org` arguments and positive `org:` `user:` `owner:` `repo:`
//     qualifiers in a `query` argument name owners.
//   * An owner listed in `ownerChildren` selects that child; one in
//     `defaultOwners` selects the default child; any other owner (a public repo
//     elsewhere) constrains nothing.
//   * One child selected -> that child. None -> the default child (this covers
//     tools with no owner at all: get_me, get_teams, ...). Owners of different
//     children in one call -> a tool error; the mux never guesses.
//
// Security: the mux never reads, mints or sees tokens or the App key; each
// child wrapper does that for itself, exactly as when it was registered
// directly. Only tool names the default child advertises are forwarded, and a
// child whose tool set differs from the default child's is fenced off (its
// calls return an error), so a child launched without the shared
// `--exclude-tools` list cannot expose a tool the others hide.
//
// Config (JSON, path given with --config):
//   command         child executable
//   sharedArgs      argv tail every child gets (toolsets, exclusions)
//   defaultOwners   logins the default child's installation covers
//   ownerChildren   {login: argv placed before sharedArgs for that child}
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Server, type CallToolResult, type Tool } from "@modelcontextprotocol/server";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const SERVER_NAME = "github";
const VERSION = "2.0.0";
const CHILD_START_TIMEOUT_MS = 60_000;
// The SDK times every request out after 60 s unless told otherwise. The mux
// never bounded a forwarded call, so only the client's own timeout does; this
// is setTimeout's ceiling.
const UNBOUNDED_MS = 2 ** 31 - 1;
const LOGIN_RE = /^[a-z0-9][a-z0-9-]*$/;
const OWNER_ARGUMENTS = ["owner", "org"] as const;
const OWNER_QUALIFIERS = ["org", "user", "owner", "repo"];
// Scanned left to right, a term is either a "quoted phrase" (search text, so a
// qualifier inside it is not one) or a qualifier. A qualifier starts a search
// term (not preceded by a word character, Unicode letters and digits included,
// or `-` other than its own negation); its value is a "quoted" string or runs
// to the next space or parenthesis.
const QUALIFIER_RE = new RegExp(
  String.raw`(?<phrase>"[^"]*")`
    + String.raw`|(?<![\p{L}\p{N}_-])(?<negated>-?)(?<key>${OWNER_QUALIFIERS.join("|")}):`
    + String.raw`(?<value>"[^"]*"|[^\s()]+)`,
  "giu",
);
const CONFIG_KEYS = ["command", "sharedArgs", "defaultOwners", "ownerChildren"];

export class ConfigError extends Error {}
export class RoutingError extends Error {}

export type MuxConfig = {
  readonly command: string;
  readonly sharedArgs: readonly string[];
  readonly defaultOwners: ReadonlySet<string>;
  readonly ownerChildren: ReadonlyMap<string, readonly string[]>;
};

type Argv = [command: string, ...args: string[]];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function login(value: unknown, where: string): string {
  if (typeof value !== "string" || !LOGIN_RE.test(value.toLowerCase())) {
    throw new ConfigError(`${where}: ${JSON.stringify(value)} is not a GitHub login`);
  }
  return value.toLowerCase();
}

function stringList(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new ConfigError(`${where} must be a list of strings`);
  }
  return value as string[];
}

const sorted = (items: Iterable<string>): string => JSON.stringify([...items].sort());

export function parseConfig(raw: unknown): MuxConfig {
  if (!isRecord(raw)) throw new ConfigError("config must be a JSON object");
  const unknown = Object.keys(raw).filter((key) => !CONFIG_KEYS.includes(key));
  const missing = CONFIG_KEYS.filter((key) => !Object.hasOwn(raw, key));
  if (unknown.length || missing.length) {
    throw new ConfigError(`config keys: unknown ${sorted(unknown)}, missing ${sorted(missing)}`);
  }
  const command = raw["command"];
  if (typeof command !== "string" || !command) throw new ConfigError("command must be a non-empty string");
  const defaultOwners = new Set(stringList(raw["defaultOwners"], "defaultOwners").map((o) => login(o, "defaultOwners")));
  const children = raw["ownerChildren"];
  if (!isRecord(children)) throw new ConfigError("ownerChildren must be an object");
  const entries = Object.entries(children);
  const ownerChildren = new Map(entries.map(([owner, args]): [string, string[]] => [
    login(owner, "ownerChildren"), stringList(args, `ownerChildren[${owner}]`),
  ]));
  if (ownerChildren.size !== entries.length) {
    throw new ConfigError("ownerChildren lists an owner twice (case-insensitively)");
  }
  const overlap = [...defaultOwners].filter((owner) => ownerChildren.has(owner));
  if (overlap.length) throw new ConfigError(`owners both default and mapped: ${sorted(overlap)}`);
  return {
    command,
    sharedArgs: stringList(raw["sharedArgs"], "sharedArgs"),
    defaultOwners,
    ownerChildren,
  };
}

export function loadConfig(path: string): MuxConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ConfigError(`cannot load ${path}: ${describe(err)}`);
  }
  return parseConfig(raw);
}

/** argv per child; key null is the default child, listed first. */
export function childArgvs(config: MuxConfig): Map<string | null, Argv> {
  const argvs = new Map<string | null, Argv>([[null, [config.command, ...config.sharedArgs]]]);
  for (const [owner, args] of config.ownerChildren) argvs.set(owner, [config.command, ...args, ...config.sharedArgs]);
  return argvs;
}

function queryOwners(query: string): Set<string> {
  // Matched over the raw query, not a tokenisation of it: free text may hold
  // apostrophes, parentheses and quotes that no tokenizer reads the way
  // GitHub does. Only a balanced "quoted phrase" hides what it contains.
  const owners = new Set<string>();
  for (const match of query.matchAll(QUALIFIER_RE)) {
    const { phrase, negated, key, value } = match.groups ?? {};
    if (phrase || negated || key === undefined || value === undefined) continue;
    const unquoted = value.replace(/^"+|"+$/g, "");
    const owner = key.toLowerCase() === "repo" ? (unquoted.split("/")[0] ?? "") : unquoted;
    if (owner) owners.add(owner.toLowerCase());
  }
  return owners;
}

export function namedOwners(args: Record<string, unknown>): Set<string> {
  const owners = new Set<string>();
  for (const key of OWNER_ARGUMENTS) {
    const value = args[key];
    if (typeof value === "string" && value) owners.add(value.toLowerCase());
  }
  const query = args["query"];
  if (typeof query === "string") for (const owner of queryOwners(query)) owners.add(owner);
  return owners;
}

/** The child (owner key, null = default) that must serve these arguments. */
export function route(args: Record<string, unknown>, config: MuxConfig): string | null {
  const selected = new Map<string | null, string[]>();
  for (const owner of namedOwners(args)) {
    const child = config.ownerChildren.has(owner) ? owner : config.defaultOwners.has(owner) ? null : undefined;
    if (child !== undefined) selected.set(child, [...(selected.get(child) ?? []), owner]);
  }
  if (selected.size > 1) {
    const groups = [...selected]
      .sort(([a], [b]) => ((a ?? "") < (b ?? "") ? -1 : 1))
      .map(([child, owners]) => `${child === null ? "default installation" : `${child} installation`}: `
        + owners.sort().join(", "))
      .join("; ");
    throw new RoutingError(
      "this call names owners served by different GitHub App installations "
        + `(${groups}); split it into one call per owner`,
    );
  }
  const [only] = selected.keys();
  return only ?? null;
}

export function toolSetMismatch(reference: Iterable<string>, other: Iterable<string>): string | null {
  const ref = new Set(reference);
  const oth = new Set(other);
  const missing = [...ref].filter((name) => !oth.has(name));
  const extra = [...oth].filter((name) => !ref.has(name));
  if (!missing.length && !extra.length) return null;
  return `tool set differs from the default child: missing ${sorted(missing)}, extra ${sorted(extra)}`;
}

/** How a search reaches a non-default installation; null if there is none. */
export function routingInstructions(config: MuxConfig): string | null {
  if (!config.ownerChildren.size) return null;
  const owners = [...config.ownerChildren.keys()].sort();
  return `Searches reach ${owners.join(", ")} only when the query names the owner with an `
    + `org:, repo:, user: or owner: qualifier (e.g. org:${owners[0]}); `
    + "other searches run on the default installation.";
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

function log(message: string): void {
  process.stderr.write(`github-mux: ${message}\n`);
}

export type ChildState =
  | { readonly kind: "ready"; readonly client: Client; readonly tools: Tool[]; readonly instructions: string | undefined }
  | { readonly kind: "fenced"; readonly reason: string };

/** One installation's child server. `state` settles once it either serves or is fenced off, and never rejects. */
export type Child = { readonly label: string; readonly state: Promise<ChildState>; stop(): Promise<void> };

/**
 * Spawn and initialise one child. A start failure, or a tool set differing
 * from `reference` (the default child's), fences the child off and shuts it down.
 */
function startChild(label: string, [command, ...args]: Argv, reference: Promise<ChildState> | null): Child {
  const transport = new StdioClientTransport({ command, args, stderr: "inherit" });
  const client = new Client({ name: "github-mux", version: VERSION });
  let stopping = false;
  let settled = false;
  let closed: Promise<void> | undefined;
  // Closing runs the SDK's stdio shutdown: close stdin, wait, then terminate
  // the child. Fencing does not wait for it, so it must never reject.
  const close = (): Promise<void> => (closed ??= transport.close().catch((err: unknown) => log(`closing ${label}: ${describe(err)}`)));
  const fence = (reason: string): ChildState => {
    void close();
    if (stopping) return { kind: "fenced", reason: "mux shutting down" };
    log(`fencing off ${label}: ${reason}`);
    return { kind: "fenced", reason };
  };
  const start = async (): Promise<ChildState> => {
    let tools: Tool[];
    try {
      const signal = AbortSignal.timeout(CHILD_START_TIMEOUT_MS);
      await client.connect(transport, { signal, timeout: UNBOUNDED_MS });
      ({ tools } = await client.listTools(undefined, { signal, timeout: UNBOUNDED_MS }));
    } catch (err) {
      return fence(`failed to start: ${describe(err)}`);
    }
    if (reference !== null) {
      const ref = await reference;
      const mismatch = toolSetMismatch(ref.kind === "ready" ? ref.tools.map((t) => t.name) : [], tools.map((t) => t.name));
      if (mismatch !== null) return fence(mismatch);
    }
    return { kind: "ready", client, tools, instructions: client.getInstructions() };
  };
  const state = start().finally(() => { settled = true; });
  return {
    label,
    state,
    // A settled child closes gracefully; one still starting has nothing to
    // close gracefully, so it is killed rather than let a hung start hold up
    // the mux's exit.
    async stop() {
      stopping = true;
      const pid = transport.pid;
      if (!settled && pid !== null) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
      await close();
      await state;
    },
  };
}

function toolError(message: string): CallToolResult {
  return { content: [{ type: "text", text: `github-mux: ${message}` }], isError: true };
}

export async function dispatch(
  name: string,
  args: Record<string, unknown>,
  config: MuxConfig,
  toolNames: ReadonlySet<string>,
  children: ReadonlyMap<string | null, Child>,
): Promise<CallToolResult> {
  if (!toolNames.has(name)) return toolError(`unknown tool ${JSON.stringify(name)}`);
  let owner: string | null;
  try {
    owner = route(args, config);
  } catch (err) {
    if (err instanceof RoutingError) return toolError(err.message);
    throw err;
  }
  const child = children.get(owner);
  if (child === undefined) return toolError(`no installation serves ${JSON.stringify(owner)}`);
  // A child still starting is waited for; startChild bounds its start.
  const state = await child.state;
  if (state.kind === "fenced") return toolError(`${child.label} installation unavailable: ${state.reason}`);
  try {
    return await state.client.callTool({ name, arguments: args }, { timeout: UNBOUNDED_MS });
  } catch (err) {
    return toolError(`${child.label} installation call failed: ${describe(err)}`);
  }
}

export function createServer(
  config: MuxConfig,
  tools: Tool[],
  instructions: string | undefined,
  children: ReadonlyMap<string | null, Child>,
): Server {
  const routing = routingInstructions(config);
  const text = routing ? (instructions ? `${instructions}\n\n${routing}` : routing) : instructions;
  const server = new Server({ name: SERVER_NAME, version: VERSION }, { capabilities: { tools: {} }, instructions: text });
  const toolNames = new Set(tools.map((tool) => tool.name));
  server.setRequestHandler("tools/list", () => ({ tools }));
  // Children validate their own input; validating here too would only add a
  // second, possibly divergent, error message.
  server.setRequestHandler("tools/call", (request) =>
    dispatch(request.params.name, request.params.arguments ?? {}, config, toolNames, children));
  return server;
}

/** Stdio server transport that also says when the client side has gone. */
class EndingStdioServerTransport extends StdioServerTransport {
  readonly #ended = Promise.withResolvers<void>();
  readonly ended: Promise<void> = this.#ended.promise;

  async close(): Promise<void> {
    await super.close();
    this.#ended.resolve();
  }
}

/**
 * Start every child at once; answer the client as soon as the default child
 * is up. Other children finish starting in the background, so a slow or hung
 * installation delays only the calls routed to it.
 */
export async function serve(config: MuxConfig): Promise<number> {
  const children = new Map<string | null, Child>();
  let defaultChild: Child | undefined;
  for (const [owner, argv] of childArgvs(config)) {
    const child = startChild(owner ?? "default", argv, defaultChild?.state ?? null);
    defaultChild ??= child; // childArgvs lists the default child first
    children.set(owner, child);
  }
  const stopAll = async (): Promise<void> => { await Promise.all([...children.values()].map((c) => c.stop())); };
  const state = await defaultChild?.state;
  if (state === undefined || state.kind === "fenced") {
    log("default child is required; exiting");
    await stopAll();
    return 1;
  }
  const wire = new EndingStdioServerTransport();
  serveStdio(() => createServer(config, state.tools, state.instructions, children), { transport: wire });
  await wire.ended;
  await stopAll();
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  let configPath: string | undefined;
  try {
    configPath = parseArgs({ args: argv, options: { config: { type: "string" } }, strict: true }).values.config;
  } catch (err) {
    log(describe(err));
    return 2;
  }
  if (!configPath) {
    log("usage: server.mts --config PATH");
    return 2;
  }
  let config: MuxConfig;
  try {
    config = loadConfig(configPath);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    log(err.message);
    return 2;
  }
  return serve(config);
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
