// Host-pinned SSH broker for smarthome CI/CD work over stdio MCP.
//
// One `ssh` tool runs a command on exactly one configured host as exactly one
// configured user. The host key is checked against a pinned known_hosts file,
// authentication goes only through the user's existing SSH agent socket (no key
// file is ever opened), and every forwarding, proxy and multiplexing channel is
// disabled. The policy (config.json beside this file) is re-read on every call.
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, constants as osConstants } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import * as z from "zod/v4";

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_COMMAND_CHARS = 16_384;

const HERE = realpathSync(import.meta.dirname);
const CONFIG_PATH = join(HERE, "config.json");

const POLICY_KEYS = [
  "version", "host", "user", "knownHostsFile", "sshExecutable", "identityAgent",
  "identityAgentRoot", "connectTimeoutSec", "maxTimeoutMs", "outputLimitChars",
] as const;
const POSITIVE_INTS = ["connectTimeoutSec", "maxTimeoutMs", "outputLimitChars"] as const;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
// Python's str.isspace() set: strip(), split() and splitlines() below match the Python broker.
const WS = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const BLANK = new RegExp(`^[${WS}]*$`);
const FIELD_SPLIT = new RegExp(`[${WS}]+`);
const TRAILING_WS = new RegExp(`[${WS}]+$`);
const LEADING_WS = new RegExp(`^[${WS}]+`);
const LINE_SPLIT = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/u;

export type Policy = {
  version: 1;
  host: string;
  user: string;
  knownHostsFile: string;
  sshExecutable: string;
  identityAgent: string;
  identityAgentRoot: string;
  connectTimeoutSec: number;
  maxTimeoutMs: number;
  outputLimitChars: number;
};

export type PolicyOptions = { baseDir?: string; runtimeDir?: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const charCount = (s: string): number => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};

/** The first `limit` characters (code points) of `s`. */
function sliceChars(s: string, limit: number): string {
  let n = 0;
  let end = 0;
  for (const ch of s) {
    if (n === limit) break;
    n++;
    end += ch.length;
  }
  return s.slice(0, end);
}

export function pathWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
}

/** From getuid(), never the environment: the policy stays non-injectable. */
export function runtimeDir(): string {
  return `/run/user/${process.getuid?.() ?? ""}`;
}

/** Expand a leading "%t" path component (systemd's runtime-dir specifier). */
function expandRuntimeDir(value: unknown, dir: string): unknown {
  if (typeof value === "string" && (value === "%t" || value.startsWith("%t/"))) return dir + value.slice(2);
  return value;
}

/**
 * Absolute path with every existing symlink resolved and `..` applied after
 * resolution, tolerating missing components (Python's Path.resolve(strict=False)).
 */
function resolveLoose(path: string): string {
  let current = "/";
  for (const part of resolve(path).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { current = dirname(current); continue; }
    const next = join(current, part);
    try { current = realpathSync(next); } catch { current = next; }
  }
  return current;
}

function requireExecutable(path: string, key: string): string {
  try {
    if (statSync(path).isFile()) { accessSync(path, constants.X_OK); return path; }
  } catch { /* reported below */ }
  throw new Error(`BROKEN safety boundary: ${key} is not executable: ${path}`);
}

function requireAgentSocket(policy: Policy): void {
  if (!pathWithin(policy.identityAgent, policy.identityAgentRoot)) {
    throw new Error("BROKEN safety boundary: identity agent is outside its allowed root");
  }
  if (!existsSync(policy.identityAgent)) {
    throw new Error(`BROKEN safety boundary: identity agent socket is unavailable: ${policy.identityAgent}`);
  }
}

function knownHostsPins(path: string, host: string): boolean {
  let body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `BROKEN safety boundary: known_hosts is missing: ${path} `
          + "(machine-local, untracked; it must pin the host key of the configured host)",
      );
    }
    throw new Error(`BROKEN safety boundary: known_hosts is unreadable: ${path}`);
  }
  for (const line of body.split(LINE_SPLIT)) {
    const fields = line.split(FIELD_SPLIT).filter((f) => f !== "");
    if (fields.length >= 3 && !line.replace(LEADING_WS, "").startsWith("#")) {
      if ((fields[0] ?? "").split(",").includes(host)) return true;
    }
  }
  return false;
}

/** Validate the policy's shape and resolve its paths; no filesystem checks. */
export function parsePolicy(config: unknown, opts: PolicyOptions = {}): Policy {
  const baseDir = opts.baseDir ?? HERE;
  const tDir = opts.runtimeDir ?? runtimeDir();
  const found = isRecord(config) ? config["smarthomeSsh"] : undefined;
  if (!isRecord(found)) throw new Error("policy must contain a smarthomeSsh object");
  const keys = Object.keys(found);
  const missing = POLICY_KEYS.filter((k) => !keys.includes(k)).sort();
  if (missing.length) throw new Error(`policy is missing keys: ${missing.join(", ")}`);
  const unknown = keys.filter((k) => !(POLICY_KEYS as readonly string[]).includes(k)).sort();
  if (unknown.length) throw new Error(`policy has unknown keys: ${unknown.join(", ")}`);
  if (found["version"] !== 1) throw new Error("unsupported policy version");
  const raw: Record<string, unknown> = { ...found };
  for (const key of ["identityAgent", "identityAgentRoot"]) raw[key] = expandRuntimeDir(raw[key], tDir);
  for (const key of ["host", "user"]) {
    const value = raw[key];
    if (typeof value !== "string" || !NAME_RE.test(value)) throw new Error(`policy ${key} must be a plain name`);
  }
  for (const key of POSITIVE_INTS) {
    const value = raw[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
      throw new Error(`policy ${key} must be a positive integer`);
    }
  }
  const ssh = raw["sshExecutable"];
  if (typeof ssh !== "string" || !isAbsolute(ssh)) throw new Error("policy sshExecutable must be an absolute path");
  const paths: Record<string, string> = {};
  for (const key of ["knownHostsFile", "identityAgent", "identityAgentRoot"]) {
    const value = raw[key];
    if (typeof value !== "string" || !value) throw new Error(`policy ${key} must be a non-empty path`);
    paths[key] = value;
  }
  for (const key of ["identityAgent", "identityAgentRoot"]) {
    if (!isAbsolute(paths[key] ?? "")) throw new Error(`policy ${key} must be an absolute path`);
  }
  return {
    version: 1,
    host: raw["host"] as string,
    user: raw["user"] as string,
    knownHostsFile: resolveLoose(resolve(baseDir, paths["knownHostsFile"] ?? "")),
    sshExecutable: ssh,
    identityAgent: resolveLoose(paths["identityAgent"] ?? ""),
    identityAgentRoot: resolveLoose(paths["identityAgentRoot"] ?? ""),
    connectTimeoutSec: raw["connectTimeoutSec"] as number,
    maxTimeoutMs: raw["maxTimeoutMs"] as number,
    outputLimitChars: raw["outputLimitChars"] as number,
  };
}

/** The policy, with the executable, the host pin and the agent socket checked. */
export function loadPolicy(config: unknown, opts: PolicyOptions = {}): Policy {
  const policy = parsePolicy(config, opts);
  requireExecutable(policy.sshExecutable, "sshExecutable");
  if (!knownHostsPins(policy.knownHostsFile, policy.host)) {
    throw new Error(`known_hosts does not pin host '${policy.host}'`);
  }
  requireAgentSocket(policy);
  return policy;
}

function loadConfig(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`BROKEN safety boundary: broker config is unreadable: ${(err as Error).message}`);
  }
}

export function validateRequest(args: unknown, policy: Policy): { command: string; timeout: number } {
  if (!isRecord(args)) throw new Error("arguments must be an object");
  const unexpected = Object.keys(args).filter((k) => k !== "command" && k !== "timeout").sort();
  if (unexpected.length) throw new Error(`unexpected fields: ${unexpected.join(", ")}`);
  const command = args["command"];
  if (typeof command !== "string" || BLANK.test(command)) throw new Error("command must be a non-empty string");
  if (command.includes("\x00")) throw new Error("command must not contain NUL");
  if (charCount(command) > MAX_COMMAND_CHARS) throw new Error(`command exceeds ${MAX_COMMAND_CHARS} characters`);
  const timeout = Object.hasOwn(args, "timeout") ? args["timeout"] : DEFAULT_TIMEOUT_MS;
  if (typeof timeout !== "number" || !Number.isInteger(timeout)) {
    throw new Error("timeout must be an integer number of milliseconds");
  }
  if (timeout <= 0 || timeout > policy.maxTimeoutMs) {
    throw new Error(`timeout must be between 1 and ${policy.maxTimeoutMs} ms`);
  }
  return { command, timeout };
}

export function buildSshArgv(command: string, policy: Policy): string[] {
  requireAgentSocket(policy);
  const options = [
    "BatchMode=yes",
    "StrictHostKeyChecking=yes",
    `UserKnownHostsFile=${policy.knownHostsFile}`,
    "GlobalKnownHostsFile=/dev/null",
    "UpdateHostKeys=no",
    `IdentityAgent=${policy.identityAgent}`,
    "IdentityFile=none",
    "ForwardAgent=no",
    "ForwardX11=no",
    "ClearAllForwardings=yes",
    "PermitLocalCommand=no",
    "ProxyCommand=none",
    "ProxyJump=none",
    "ControlMaster=no",
    "ControlPath=none",
    `ConnectTimeout=${policy.connectTimeoutSec}`,
    "ServerAliveInterval=15",
    "ServerAliveCountMax=3",
    "LogLevel=ERROR",
  ];
  const argv = [policy.sshExecutable, "-F", "/dev/null", "-T"];
  for (const option of options) argv.push("-o", option);
  argv.push("--", `${policy.user}@${policy.host}`, command);
  return argv;
}

export function sshEnv(_policy: Policy): Record<string, string> {
  return { PATH: "/run/current-system/sw/bin:/usr/bin:/bin", HOME: homedir(), LANG: "C.UTF-8" };
}

export type RunResult = { rc: number; stdout: string; stderr: string };
export type RunArgv = (argv: readonly string[], env: Record<string, string>, timeoutMs: number, signal?: AbortSignal) => Promise<RunResult>;

const decode = (chunks: Buffer[]): string => Buffer.concat(chunks).toString("utf8").replace(/\r\n?/g, "\n");

/**
 * Run a prevalidated argv directly, never through a local shell, in its own
 * session. On timeout the group gets SIGTERM, then SIGKILL after 2 s; a
 * cancelled call (`signal`) gets SIGTERM.
 */
export const runArgv: RunArgv = (argv, env, timeoutMs, signal) => new Promise((done, fail) => {
  const [file, ...args] = argv;
  const child = spawn(file ?? "", args, { stdio: ["ignore", "pipe", "pipe"], env, detached: true });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on("data", (b: Buffer) => out.push(b));
  child.stderr.on("data", (b: Buffer) => err.push(b));
  const signalGroup = (sig: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    try { process.kill(-child.pid, sig); } catch {
      try { child.kill(sig); } catch { /* already gone */ }
    }
  };
  let timedOut = false;
  let settled = false;
  const timers: NodeJS.Timeout[] = [];
  const onAbort = (): void => signalGroup("SIGTERM");
  const finish = (rc: number): void => {
    if (settled) return;
    settled = true;
    for (const t of timers) clearTimeout(t);
    signal?.removeEventListener("abort", onAbort);
    const stdout = decode(out);
    let stderr = decode(err);
    if (timedOut) {
      const warning = `[smarthome-ssh] command exceeded timeout of ${timeoutMs} ms; the local ssh `
        + "client was stopped, but the remote command may still be running.";
      stderr = `${stderr}\n${warning}`.replace(LEADING_WS, "").replace(TRAILING_WS, "");
      rc = 124;
    }
    done({ rc, stdout, stderr });
  };
  child.on("error", (e) => {
    if (settled) return;
    settled = true;
    for (const t of timers) clearTimeout(t);
    signal?.removeEventListener("abort", onAbort);
    fail(e);
  });
  child.on("close", (code, sig) => finish(code ?? -(sig ? osConstants.signals[sig] : 1)));
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  timers.push(setTimeout(() => {
    timedOut = true;
    signalGroup("SIGTERM");
    timers.push(setTimeout(() => {
      signalGroup("SIGKILL");
      timers.push(setTimeout(() => finish(124), 2000));
    }, 2000));
  }, Math.max(1, timeoutMs)));
});

// Prefix-shaped secrets are replaced before output reaches the model. `\b` is
// Python's Unicode-aware word boundary, so the matches equal the Python broker's.
const W = "[\\p{L}\\p{N}_]";
const B = `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;
const SECRET_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["anthropic-api", /sk-ant-(?:api|oat)\p{Nd}{2}-[A-Za-z0-9_\-]{20,}/gu],
  ["openai-project", /sk-proj-[A-Za-z0-9_\-]{20,}/gu],
  ["openai-legacy", /sk-[A-Za-z0-9]{20,}/gu],
  ["github-token", new RegExp(`${B}gh[psoure]_[A-Za-z0-9]{36,}${B}`, "gu")],
  ["github-pat", new RegExp(`${B}github_pat_[A-Za-z0-9_]{82}${B}`, "gu")],
  ["slack-token", new RegExp(`${B}xox[boaprs]-[A-Za-z0-9\\-]{10,}${B}`, "gu")],
  ["aws-access", new RegExp(`${B}AKIA[0-9A-Z]{16}${B}`, "gu")],
  ["jwt", new RegExp(`${B}eyJ[A-Za-z0-9_\\-]{10,}\\.eyJ[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{10,}${B}`, "gu")],
  ["tavily-key", new RegExp(`${B}tvly-[A-Za-z0-9_\\-]{20,}${B}`, "gu")],
  ["age-secret-key", new RegExp(`${B}AGE-SECRET-KEY-1[0-9A-Z]{58}${B}`, "gu")],
];
const PRIVATE_KEY_RE = new RegExp(
  "-----BEGIN (?:[A-Z0-9 ]*)PRIVATE KEY(?: BLOCK)?-----"
    + "(?:[\\s\\S]*?-----END (?:[A-Z0-9 ]*)PRIVATE KEY(?: BLOCK)?-----|[\\s\\S]*$)",
  "gu",
);

function redactSecrets(body: string): string {
  let out = body.replace(PRIVATE_KEY_RE, (m) => `[REDACTED:private-key:${charCount(m)}chars]`);
  for (const [label, pat] of SECRET_PATTERNS) out = out.replace(pat, (m) => `[REDACTED:${label}:${charCount(m)}chars]`);
  return out;
}

export function composeOutput(rc: number, stdout: string, stderr: string, limit: number): string {
  const parts: string[] = [];
  if (stdout) parts.push(stdout.replace(TRAILING_WS, ""));
  if (stderr) parts.push(`--- stderr ---\n${stderr.replace(TRAILING_WS, "")}`);
  parts.push(`--- exit ${rc} ---`);
  const combined = redactSecrets(parts.join("\n"));
  return charCount(combined) > limit ? `${sliceChars(combined, limit)}\n[smarthome-ssh] output truncated` : combined;
}

export type Deps = { configPath?: string; run?: RunArgv };

export function createServer(deps: Deps = {}): McpServer {
  const configPath = deps.configPath ?? CONFIG_PATH;
  const run = deps.run ?? runArgv;
  const server = new McpServer({ name: "smarthome-ssh", version: "1.0.0" });
  server.registerTool(
    "ssh",
    {
      description: "Runs one command on the smarthome home-server over SSH as the pinned "
        + "administrator account. The host key is pinned and authentication uses "
        + "the existing SSH agent; forwarding and proxies are disabled. The command "
        + "is interpreted by the remote login shell. Returns stdout, stderr, and the "
        + "exit code. On timeout the local client stops but the remote command may "
        + "keep running; use systemd-run or nohup remotely for long jobs.",
      inputSchema: z.strictObject({
        command: z.string().describe("Command line to run on home-server."),
        timeout: z.number().int().optional().describe(`Timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}).`),
      }),
    },
    async (args, ctx) => {
      try {
        const policy = loadPolicy(loadConfig(configPath));
        const request = validateRequest(args, policy);
        const argv = buildSshArgv(request.command, policy);
        const res = await run(argv, sshEnv(policy), request.timeout, ctx.mcpReq.signal);
        return { content: [{ type: "text", text: composeOutput(res.rc, res.stdout, res.stderr, policy.outputLimitChars) }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }] };
      }
    },
  );
  return server;
}

if (import.meta.main) serveStdio(() => createServer());
