// Structured agent-config e2e broker over stdio MCP.
//
// A sandboxed agent session cannot run the real headless agent that
// scripts/agent-e2e/agent_e2e.py drives (Codex: no network, getaddrinfo
// EAI_AGAIN). This server runs outside the sandbox and exposes one `run` tool:
// an old/new campaign of one scenario, nothing else.
//
// - The harness is origin/master's, checked out fresh per campaign from the
//   broker's own mirror of the canonical remote; neither a candidate ref nor
//   any local checkout replaces it, and git never runs in a local checkout.
// - Both arms are refs on origin (`origin/<branch>` or a commit reachable from
//   one), resolved to full SHAs before the run: only pushed, reviewable config
//   is ever staged.
// - The scenario comes from the new ref's tests/agent-e2e tree, by name.
// - Model, sample count, parallelism, per-run budget, per-run timeout and the
//   whole call's worst-case wall time are bounded by config.json.
// - At most maxCampaigns campaigns at once, each holding a slot lock until its
//   unit stops. Git work on the shared mirror is serialised by a separate lock
//   held only during setup. One maxQueueSec deadline bounds both waits.
// - No caller-chosen paths, commands or environment.
//
// Node has no flock(2): util-linux `flock`, from the policy path, locks an fd
// it inherits from this process. The lock belongs to the open file
// description, so it stays held through this process's fd and every child
// that inherits it, exactly as with an in-process flock.
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { spawn, type ChildProcess, type SpawnOptions, type StdioOptions } from "node:child_process";
import {
  accessSync, chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, readSync, realpathSync, rmdirSync, existsSync, ftruncateSync, statSync, unlinkSync,
  writeFileSync, writeSync, type Stats,
} from "node:fs";
import { constants as osConstants, homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { getSystemErrorMessage } from "node:util";
import * as z from "zod/v4";

const HERE = import.meta.dirname;
export const TAG = "[agent-e2e-broker]";
const GROUP_WATCHDOG = readFileSync(join(HERE, "group_watchdog.py"), "utf8");
const SCOPE_ABSTRACT_SOCKETS = readFileSync(join(HERE, "scope_abstract_sockets.py"), "utf8");
const VERIFY_THEN_EXEC = readFileSync(join(HERE, "verify_then_exec.sh"), "utf8");

const POLICY_KEYS = ["version", "remoteUrl", "stateDir", "harness", "scenarioRoot", "claudeExecutable",
  "path", "models", "maxSamples", "maxJobs", "maxBudgetUsd", "maxTimeoutSec", "maxCallSec", "outputLimitChars",
  "readOnlyPaths"] as const;
// Optional, so config.json need not name them: a broker still running older
// code re-reads that file on every call and refuses keys it does not know.
const POLICY_DEFAULTS = { maxCampaigns: 3, maxQueueSec: 1800 } as const;
const POSITIVE_INTS = ["maxSamples", "maxJobs", "maxTimeoutSec", "maxCallSec", "outputLimitChars",
  "maxCampaigns", "maxQueueSec"] as const;
export const SLOT_POLL_SEC = 2.0;
const GIT_GRACE_SEC = 5;
// Worst case of the setup steps' own timeouts, in order: mirror init 60,
// fetch 300, three refs resolved at up to 2 x 60 each, three scenario
// cat-files at 60, harness cat-file 60 + clone 120 + checkout 120, scenario
// archive: tar 120 then archive wait 120. prune's local removal is not bounded
// and is assumed small (a week of campaign dirs). The client timeout must
// cover maxQueueSec + this + the longest run. The one Claude Code applies is
// nixos-config's modules/nixos/claude-mcp-servers.nix registration (mirrored
// into ~/.claude.json); runtime/mcp-servers.json carries the same value for
// Codex and the e2e arms.
export const SETUP_BOUND_SEC = 60 + 300 + 3 * 2 * 60 + 3 * 60 + 60 + 120 + 120 + 120 + 120;
const ARGS = new Set(["scenario", "old_ref", "new_ref", "model", "n", "jobs", "budget_usd", "timeout_sec"]);
const SCENARIO_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const BRANCH_RE = /^origin\/[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const RUN_FILES = ["prompt.md", "setup.sh", "check.sh"];
const MAX_READ_BYTES = 256 * 1024;
export const RETAIN_SEC = 7 * 86400;
// systemd splits and unquotes path-list properties (BindPaths=, ...) and
// expands % specifiers, so a path is used only when nothing in it is special.
const PLAIN_PATH_RE = /^\/[A-Za-z0-9._@+/-]*$/;
const MAX_PATH_CHARS = 4096;
const ROOTS = ["Repos", "worktrees"];
const O_PATH = 0o10000000;

// ----------------------------------------------------------------- small helpers

export class TimeoutExpired extends Error {
  constructor(argv: readonly string[], seconds: number) {
    super(`Command '${argv.join(" ")}' timed out after ${seconds} seconds`);
    this.name = "TimeoutExpired";
  }
}

/** The value is NOT known to be clean. Never carries the value's text. */
export class ScanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScanError";
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function errno(e: unknown): string | undefined {
  return (e as { code?: string } | null)?.code;
}

function strerror(e: unknown): string {
  const n = (e as { errno?: number } | null)?.errno;
  return typeof n === "number" ? getSystemErrorMessage(n) : message(e);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v);
}

function isNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function lexists(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}

function cpLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

function cpHead(s: string, n: number): string {
  return s.length <= n ? s : Array.from(s).slice(0, n).join("");
}

function cpTail(s: string, n: number): string {
  return s.length <= n ? s : Array.from(s).slice(-n).join("");
}

function splitLines(s: string): string[] {
  return s === "" ? [] : s.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
}

/** printf("%g"): six significant digits, exponent form outside [1e-4, 1e6). */
function formatG(x: number): string {
  if (x === 0) return "0";
  const [mant = "0", expText = "0"] = x.toExponential(5).split("e");
  const exp = Number(expText);
  if (exp < -4 || exp >= 6) {
    const m = mant.includes(".") ? mant.replace(/0+$/, "").replace(/\.$/, "") : mant;
    return `${m}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
  }
  const fixed = x.toFixed(Math.max(0, 5 - exp));
  return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
}

/** Python's str() of a JSON value, as the old broker printed verdict fields. */
function pyStr(v: unknown): string {
  if (v === undefined || v === null) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : JSON.stringify(v);
}

const NON_PRINTABLE = /[\p{C}\p{Z}]/u;

/** Python's repr() of a string. */
export function pyRepr(v: unknown): string {
  if (typeof v !== "string") return pyStr(v);
  const quote = v.includes("'") && !v.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of v) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === "\\" || ch === quote) out += "\\" + ch;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch !== " " && NON_PRINTABLE.test(ch)) {
      out += cp < 0x100 ? `\\x${cp.toString(16).padStart(2, "0")}`
        : cp < 0x10000 ? `\\u${cp.toString(16).padStart(4, "0")}` : `\\U${cp.toString(16).padStart(8, "0")}`;
    } else out += ch;
  }
  return out + quote;
}

/** os.path.realpath without strict: the existing prefix resolved, the rest appended. */
function realpathLoose(p: string): string {
  try { return realpathSync(p); } catch { /* resolve the parent */ }
  const parent = dirname(p);
  if (parent === p) return p;
  const base = realpathLoose(parent);
  const name = basename(p);
  if (name === "..") return dirname(base);
  if (name === "." || name === "") return base;
  return base === "/" ? `/${name}` : `${base}/${name}`;
}

/** shutil.which(name, path=dirs): an executable non-directory in the first dir that has one. */
function which(name: string, dirs: readonly string[]): string | null {
  for (const dir of dirs) {
    const p = join(dir, name);
    try {
      accessSync(p, constants.X_OK);
      if (!statSync(p).isDirectory()) return p;
    } catch { /* next */ }
  }
  return null;
}

/** shutil.rmtree(ignore_errors=True): follows no link, keeps going past errors. */
function rmtree(path: string): void {
  let st: Stats;
  try { st = lstatSync(path); } catch { return; }
  if (!st.isDirectory()) {
    try { unlinkSync(path); } catch { /* ignored */ }
    return;
  }
  let names: string[] = [];
  try { names = readdirSync(path); } catch { /* ignored */ }
  for (const name of names) rmtree(join(path, name));
  try { rmdirSync(path); } catch { /* ignored */ }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ----------------------------------------------------------------- paths (broker_paths.py)

function roots(home: string): string[] {
  return ROOTS.map((r) => realpathLoose(join(home, r)));
}

function below(root: string, path: string): boolean {
  return path.startsWith(root === "/" ? "/" : `${root}/`) && path !== root;
}

function parts(path: string): string[] {
  return path.split("/").filter((p) => p !== "");
}

// git takes a directory for a git dir only if it holds HEAD itself (setup.c,
// is_git_directory); objects and refs may live elsewhere through commondir, and
// HEAD may be a symlink. So whatever holds a HEAD entry counts.
function isGitDir(path: string): boolean {
  try {
    lstatSync(join(path, "HEAD"));
  } catch (e) {
    if (errno(e) === "ENOENT" || errno(e) === "ENOTDIR") return false;
    throw e;
  }
  return true;
}

/**
 * [real path, "dev:ino"] of RAW, a directory under ~/Repos or ~/worktrees.
 *
 * The last component is not followed: a symlink there is refused, so the inode
 * returned is the one a later bind mount must still find. A path in or at a
 * git directory is refused, bare ones included.
 */
export function canonical(raw: unknown, home: string): [string, string] {
  if (typeof raw !== "string" || !isAbsolute(raw) || raw.includes("\0") || raw.length > MAX_PATH_CHARS
      || raw.split("/").includes("..")) {
    throw new Error(`${pyRepr(raw)} must be an absolute path without '..'`);
  }
  let path = normalize(raw);
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  const parent = realpathLoose(dirname(path));
  const real = basename(path) === "" ? parent : parent === "/" ? `/${basename(path)}` : `${parent}/${basename(path)}`;
  let st;
  try {
    st = lstatSync(real, { bigint: true });
  } catch {
    throw new Error(`${path} does not exist`);
  }
  if (!PLAIN_PATH_RE.test(real)) throw new Error(`${pyRepr(real)} has characters other than [A-Za-z0-9._@+/-]`);
  if (!st.isDirectory()) throw new Error(`${path} is not a directory (a symlink is refused)`);
  const root = roots(home).find((r) => below(r, real));
  if (root === undefined) throw new Error(`${path} is not inside ~/Repos or ~/worktrees`);
  const ancestors: string[] = [];
  for (let p = real; below(root, p); p = dirname(p)) ancestors.push(p);
  if (parts(path).includes(".git") || parts(real).includes(".git") || ancestors.some(isGitDir)) {
    throw new Error(`${path} is inside a git directory`);
  }
  return [real, `${st.dev}:${st.ino}`];
}

function verifyBindsArgs(statBin: string, pairs: readonly (readonly [string, string])[]): string[] {
  if (!isAbsolute(statBin)) throw new Error(`stat must be an absolute path: ${pyRepr(statBin)}`);
  return [statBin, ...pairs.flatMap(([p, ident]) => [p, ident]), "--"];
}

// ----------------------------------------------------------------- policy and request

export type Policy = {
  version: number; remoteUrl: string; stateDir: string; harness: string; scenarioRoot: string;
  claudeExecutable: string; path: string[]; models: string[]; maxSamples: number; maxJobs: number;
  maxBudgetUsd: number; maxTimeoutSec: number; maxCallSec: number; outputLimitChars: number;
  maxCampaigns: number; maxQueueSec: number; readOnlyPaths: [string, string][];
  mirror: string; slots: string[]; lock: string; campaigns: string;
  /** Set only while setup holds the mirror lock: git children inherit it. */
  mirrorFd?: number;
  /** Set only during setup: its cancellation point reads it. */
  signal?: AbortSignal | undefined;
};

/** What a function reads of the policy: the tool path alone, for the scrub and probe helpers. */
export type PathPolicy = Pick<Policy, "path">;
export type GitPolicy = Pick<Policy, "path" | "stateDir" | "mirror" | "mirrorFd" | "signal">;

function absPath(value: unknown, key: string): string {
  if (typeof value !== "string" || !isAbsolute(value)) throw new Error(`policy ${key} must be an absolute path`);
  return value;
}

export type Request = {
  scenario: string; old_ref: string; new_ref: string; model: string; n: number; jobs: number;
  timeout: number; budget: number; callTimeout: number;
};

function boundedInt(args: Record<string, unknown>, key: string, dflt: number, cap: number): number {
  const value = args[key] ?? dflt;
  if (!isInt(value) || value < 1 || value > cap) throw new Error(`${key} must be an integer between 1 and ${cap}`);
  return value;
}

export function validateRequest(args: unknown, policy: Policy): Request {
  if (!isPlainObject(args)) throw new Error("arguments must be an object");
  const unexpected = Object.keys(args).filter((k) => !ARGS.has(k)).sort();
  if (unexpected.length) throw new Error(`unexpected fields: ${unexpected.join(", ")}`);
  const scenario = args["scenario"];
  if (typeof scenario !== "string" || !SCENARIO_RE.test(scenario)) {
    throw new Error("scenario must be a tests/agent-e2e directory name ([a-z0-9-])");
  }
  const refs: Record<"old_ref" | "new_ref", string> = { old_ref: "", new_ref: "" };
  for (const key of ["old_ref", "new_ref"] as const) {
    const ref = args[key];
    if (typeof ref !== "string" || !(SHA_RE.test(ref) || (BRANCH_RE.test(ref) && !ref.includes("..")
        && !ref.includes("//") && !ref.endsWith(".") && !ref.endsWith("/") && !ref.endsWith(".lock")))) {
      throw new Error(`${key} must be origin/<branch> or a full 40-hex commit`);
    }
    refs[key] = ref;
  }
  const model = args["model"];
  if (typeof model !== "string" || !policy.models.includes(model)) {
    throw new Error(`model must be one of: ${policy.models.join(", ")}`);
  }
  const n = boundedInt(args, "n", 1, policy.maxSamples);
  const jobs = boundedInt(args, "jobs", 1, policy.maxJobs);
  const timeout = boundedInt(args, "timeout_sec", policy.maxTimeoutSec, policy.maxTimeoutSec);
  const budget = args["budget_usd"] ?? policy.maxBudgetUsd;
  if (!isNumber(budget) || !(budget > 0 && budget <= policy.maxBudgetUsd)) {
    throw new Error(`budget_usd must be in (0, ${pyStr(policy.maxBudgetUsd)}]`);
  }
  const worst = Math.ceil((2 * n) / jobs) * timeout;
  if (worst > policy.maxCallSec) {
    throw new Error(`worst-case wall time ${worst}s (2 arms x n=${n} / jobs=${jobs} x ${timeout}s) exceeds `
      + `${policy.maxCallSec}s; lower n or timeout_sec`);
  }
  return { scenario, ...refs, model, n, jobs, timeout, budget, callTimeout: worst + 120 };
}

// ----------------------------------------------------------------- processes

/** A started child, its output collected as it comes. */
export class Proc {
  readonly child: ChildProcess;
  stdout = "";
  stderr = "";
  private readonly closed: Promise<number>;

  constructor(child: ChildProcess, collect: boolean) {
    this.child = child;
    if (collect) {
      child.stdout?.setEncoding("utf8").on("data", (d: string) => { this.stdout += d; });
      child.stderr?.setEncoding("utf8").on("data", (d: string) => { this.stderr += d; });
    }
    child.on("error", () => { /* reported by start(), or by the exit status */ });
    this.closed = new Promise((resolve) => {
      child.on("close", (code, signal) => resolve(code ?? -(signal ? osConstants.signals[signal] : 0)));
    });
  }

  get pid(): number {
    return this.child.pid ?? 0;
  }

  get running(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  /** The exit status (a signal death as -signal) once its pipes close, or null after MS. */
  wait(): Promise<number>;
  wait(ms: number): Promise<number | null>;
  async wait(ms?: number): Promise<number | null> {
    if (ms === undefined) return this.closed;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
    try {
      return await Promise.race([this.closed, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  signalGroup(sig: NodeJS.Signals): void {
    try { process.kill(-this.pid, sig); } catch { /* already gone */ }
  }
}

type StartOptions = {
  env?: Record<string, string>;
  stdin?: "ignore" | "pipe";
  stdout?: "pipe" | "ignore";
  stderr?: "pipe" | "ignore";
  detached?: boolean;
  fds?: readonly number[];
  collect?: boolean;
};

export type Done = { code: number; stdout: string; stderr: string };

// Sandboxed sessions can write the config checkout, and git runs programs its
// config names, so the broker never runs git there (gitsecurityboundary(7)).
// It keeps its own bare mirror outside every sandbox write root, fetched from
// the canonical remote by URL and refspec, with no agent socket, a scrubbed
// environment, and command-line overrides of what config could make git run.
const GIT_OVERRIDES = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
  "-c", "credential.helper=", "-c", "core.pager=cat", "-c", "gc.auto=0",
  "-c", "maintenance.auto=false", "-c", "fetch.recurseSubmodules=false"];

function gitEnv(policy: GitPolicy, protocol: string): Record<string, string> {
  return {
    PATH: policy.path.join(":"), LANG: "C.UTF-8", HOME: join(policy.stateDir, "home"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(policy.stateDir, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: protocol, GIT_PROTOCOL_FROM_USER: "0", GIT_NO_LAZY_FETCH: "1",
  };
}

function remoteProtocol(policy: Policy): string {
  return policy.remoteUrl.split("://", 1)[0] ?? "";
}

function mirrorFds(policy: GitPolicy): number[] {
  return policy.mirrorFd !== undefined ? [policy.mirrorFd] : [];
}

/** Setup's cancellation point. Every git child of setup is spawned after this,
 * so a cancel stops setup before its next git, wherever it lands. */
function checkCancel(policy: GitPolicy): void {
  if (policy.signal?.aborted) throw new Error("cancelled during campaign setup");
}

// Built from scratch: no caller tokens, agent sockets or API keys reach the
// run. `claude -p` authenticates with the subscription credentials file.
function runEnv(policy: PathPolicy): Record<string, string> {
  const user = process.env["USER"] ?? "";
  return { HOME: homedir(), USER: user, LOGNAME: user, PATH: policy.path.join(":"), LANG: "C.UTF-8" };
}

function managerEnv(policy: PathPolicy): Record<string, string> {
  return { ...runEnv(policy), XDG_RUNTIME_DIR: `/run/user/${process.getuid?.() ?? 0}` };
}

// Every path the broker or the systemd manager writes lies in stateDir,
// outside every sandbox write root: in a shared root such as /tmp, a planted
// symlink or a guessed campaign name redirected those writes into the owner's files.
function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const st = lstatSync(path);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0) {
    throw new Error(`BROKEN safety boundary: ${path} is not a private directory of this user`);
  }
  return path;
}

// Everything under a campaign's output dir was writable by scenario code, so
// no component is followed if it is a symlink, only a regular file is read,
// and at most LIMIT bytes of it. Each component is opened beneath the last
// one's fd, through /proc/self/fd, as openat(2) would.
export function readBeneath(root: string, rel: string, limit = MAX_READ_BYTES, tail = true): string {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW;
  const fds: number[] = [];
  const beneath = (name: string): string => `/proc/self/fd/${fds.at(-1)}/${name}`;
  try {
    fds.push(openSync(root, flags | constants.O_DIRECTORY));
    const dirs = rel.split("/");
    const name = dirs.pop() ?? "";
    for (const d of dirs) fds.push(openSync(beneath(d), flags | constants.O_DIRECTORY));
    fds.push(openSync(beneath(name), flags | constants.O_NONBLOCK));
    const fd = fds.at(-1) ?? -1;
    const st = fstatSync(fd);
    if (!st.isFile()) return `[${rel}: not a regular file; not read]`;
    let position = tail ? Math.max(0, st.size - limit) : 0;
    const buf = Buffer.alloc(Math.min(limit, 1 << 20));
    const chunks: Buffer[] = [];
    let left = limit;
    while (left > 0) {
      const got = readSync(fd, buf, 0, Math.min(left, buf.length), position);
      if (got === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, got)));
      left -= got;
      position += got;
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch (e) {
    if (errno(e) === "ENOENT") return "";
    return `[${rel}: not read: ${strerror(e)}]`;
  } finally {
    for (const fd of fds) closeSync(fd);
  }
}

/** chmod the directory PATH itself, never through a link at PATH. O_PATH opens
 * it whatever its mode; /proc/self/fd then names that very inode. */
function setDirMode(path: string, mode: number): void {
  const fd = openSync(path, O_PATH | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    chmodSync(`/proc/self/fd/${fd}`, mode);
  } finally {
    closeSync(fd);
  }
}

/** Give every directory under ROOT its owner bits back, so it can be emptied:
 * a run can leave a mode-000 directory the scrub never could, and its campaign
 * would otherwise outlive every prune. Links are never followed. */
function unlockTree(root: string): void {
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name);
    try { setDirMode(path, 0o700); } catch { continue; } // gone: the removal, which follows nothing, decides
    unlockTree(path);
  }
}

// ----------------------------------------------------------------- the unit

// The harness runs in a hardened user unit, because scenario setup.sh and
// check.sh come from a pushed branch and run as the owner. What stays
// reachable is what a campaign needs: its output dir, the Claude login, the
// harness checkout, scenarios, mirror and readOnlyPaths (targets of its skill
// symlinks) read-only, and the network. bwrap, which the harness puts the
// agent under, must still mount a fresh /proc; ProtectKernelTunables=,
// ProtectKernelLogs= and ProtectHostname= overmount /proc and make the kernel
// refuse that (measured), so they are left out. Under PrivatePIDs= the harness
// is PID 1 and ignores SIGTERM, hence KillSignal=SIGKILL.
export const HARDENING = [
  "ProtectSystem=strict", "ProtectHome=tmpfs", "PrivateTmp=yes", "PrivateUsers=self",
  "NoNewPrivileges=yes", "PrivatePIDs=yes", "PrivateIPC=yes", "PrivateDevices=yes",
  "ProtectKernelModules=yes", "ProtectControlGroups=yes", "ProtectClock=yes",
  "LockPersonality=yes", "RestrictRealtime=yes", "RestrictSUIDSGID=yes",
  "CapabilityBoundingSet=", "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK",
  "SystemCallFilter=@system-service @mount", "SystemCallErrorNumber=EPERM",
  "RestrictNamespaces=user mnt pid net",
] as const;
export const HIDDEN = ["/run/github-app", "/run/dbus", "/run/nscd", "/run/agenix", "/run/agenix.d", "/run/secrets"] as const;
export const UNIT_PREFIX = "claude-agent-e2e-";

function unitProperties(policy: Policy, campaign: string, runtime: number): string[] {
  const home = homedir();
  const exe = policy.claudeExecutable;
  const out = join(campaign, "out");
  return [
    "Type=exec", "Description=agent-e2e campaign", `RuntimeMaxSec=${runtime}`, "KillSignal=SIGKILL",
    `WorkingDirectory=${out}`, `StandardOutput=append:${campaign}/harness.out`,
    `StandardError=append:${campaign}/harness.err`,
    ...HARDENING,
    ...HIDDEN.map((p) => `InaccessiblePaths=-${p}`),
    `BindPaths=${out}`, `BindPaths=-${home}/.claude/.credentials.json`,
    // The harness checkout borrows the mirror's objects (clone --shared).
    ...[join(campaign, "harness"), join(campaign, "scenarios"), policy.mirror, ...policy.readOnlyPaths.map(([p]) => p)]
      .map((p) => `BindReadOnlyPaths=${p}`),
    ...[join(home, ".claude/plugins"), join(home, ".config/caveman"),
      // dcg's config.toml links through the nix store back to this one.
      join(home, ".config/dcg"), join(home, ".claude/dcg.toml"),
      dirname(exe), dirname(realpathLoose(exe))].map((p) => `BindReadOnlyPaths=-${p}`),
  ];
}

// The supervisor is signalled by the kernel when the broker dies (pdeathsig);
// it then stops the unit and kills its own group. It also holds the campaign
// slot lock, so the slot frees only once the unit has stopped.
const SUPERVISOR = 'unit=$1; systemctl=$2; shift 2; trap "$systemctl --user stop $unit.service; kill -KILL 0" TERM; "$@" & wait $!';

// ----------------------------------------------------------------- scrub

// Secret detection everywhere in this config is the `secret-redact` CLI
// (nixos-config's pkgs.secret-redact: gitleaks with pinned rules), the engine
// the output-redaction hook and the aggregator use, through the same contract
// as runtime/hooks/secret_redaction.py.
const SECRET_REDACT = "secret-redact";
const REDACT_TIMEOUT = 120;
const MAX_SCAN_CHARS = 8 * 1024 * 1024;
export const SCRUB_REPORT_LINES = 10;
const LOGS = ["harness.out", "harness.err"]; // in the campaign dir; the unit appends to them
export const SCRUB_REPORT_CHARS = 4000; // the whole scrub section of one response
const SCRUBBED_MARK = "scrubbed"; // in the campaign dir, which no unit can write
const REPORTED_MARK = "scrub-reported";
const LOG_SCAN_BYTES = 4 * 1024 * 1024;

/** The scrub reports that lead a response, capped at SCRUB_REPORT_CHARS. */
export function scrubSection(...reports: string[]): string {
  let section = reports.filter((r) => r).join("\n");
  if (cpLength(section) > SCRUB_REPORT_CHARS) section = cpHead(section, SCRUB_REPORT_CHARS) + `\n${TAG} scrub reports cut`;
  return section;
}

/** Create CAMPAIGN/NAME. Returns an error report, or ""; never throws: a
 * missing mark only means the next sweep looks at the campaign again. */
function mark(campaign: string, name: string): string {
  try {
    closeSync(openSync(join(campaign, name), constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600));
  } catch (e) {
    return `${TAG} could not mark ${basename(campaign)} ${name}; the next sweep retries: ${message(e)}`;
  }
  return "";
}

function reportVerdicts(out: string, scenario: string, n: number): string {
  const lines: string[] = [];
  for (const arm of ["new", "old"]) {
    for (let i = 1; i <= n; i++) {
      const run = `runs/${scenario}/${arm}/${i}`;
      let v: unknown;
      try {
        v = JSON.parse(readBeneath(out, `${run}/verdict.json`, MAX_READ_BYTES, false));
      } catch {
        continue;
      }
      if (!isPlainObject(v)) continue;
      const text = readBeneath(out, `${run}/final.txt`, 4096, false).trim();
      lines.push(`- ${pyStr(v["arm"])}#${pyStr(v["run"])} ${pyStr(v["verdict"])} `
        + `($${pyStr(v["cost_usd"])}, ${pyStr(v["seconds"])}s): ${pyStr("why" in v ? v["why"] : "")}\n`
        + `  run dir: ${join(out, run)}\n  final.txt: ${pyRepr(cpHead(text, 600))}`);
    }
  }
  return lines.join("\n");
}

// ----------------------------------------------------------------- the broker

/** The broker's operations. Each is a method so a test can stand in for one. */
export class Broker {
  configPath = join(HERE, "config.json");
  protocol = "https";
  // The deployed harness beside this server, not the campaign's master
  // checkout: `scrub` must exist whenever this code does, and that checkout is deleted.
  scrubber = join(HERE, "../../scripts/agent-e2e/agent_e2e.py");
  scrubTimeoutSec = 600;
  tarTimeoutSec = 120;
  slotPollSec = SLOT_POLL_SEC;

  loadConfig(): unknown {
    try {
      return JSON.parse(readFileSync(this.configPath, "utf8"));
    } catch (e) {
      throw new Error(`BROKEN safety boundary: broker config is unreadable: ${message(e)}`);
    }
  }

  loadPolicy(config: unknown): Policy {
    const raw0 = isPlainObject(config) ? config["agentE2eBroker"] : undefined;
    if (!isPlainObject(raw0)) throw new Error("policy must contain an agentE2eBroker object");
    const keys = Object.keys(raw0);
    const missing = POLICY_KEYS.filter((k) => !keys.includes(k)).sort();
    if (missing.length) throw new Error(`policy is missing keys: ${missing.join(", ")}`);
    const known = new Set<string>([...POLICY_KEYS, ...Object.keys(POLICY_DEFAULTS)]);
    const unknown = keys.filter((k) => !known.has(k)).sort();
    if (unknown.length) throw new Error(`policy has unknown keys: ${unknown.join(", ")}`);
    const raw: Record<string, unknown> = { ...POLICY_DEFAULTS, ...raw0 };
    if (raw["version"] !== 1) throw new Error("unsupported policy version");
    for (const key of POSITIVE_INTS) {
      const value = raw[key];
      if (!isInt(value) || value <= 0) throw new Error(`policy ${key} must be a positive integer`);
    }
    const budget = raw["maxBudgetUsd"];
    if (!isNumber(budget) || budget <= 0) throw new Error("policy maxBudgetUsd must be a positive number");
    const models = raw["models"];
    if (!Array.isArray(models) || !models.length || !models.every((m) => typeof m === "string" && /^[a-z0-9.-]{1,64}$/.test(m))) {
      throw new Error("policy models must be a non-empty list of model aliases");
    }
    const path = raw["path"];
    if (!Array.isArray(path) || !path.length || !path.every((p) => typeof p === "string" && isAbsolute(p) && !p.includes(":"))) {
      throw new Error("policy path must be a non-empty list of absolute directories");
    }
    for (const key of ["harness", "scenarioRoot"]) {
      const rel = raw[key];
      if (typeof rel !== "string" || !rel || isAbsolute(rel) || rel.split("/").includes("..")) {
        throw new Error(`policy ${key} must be a repo-relative path`);
      }
    }
    const extra = raw["readOnlyPaths"];
    if (!Array.isArray(extra)) throw new Error("policy readOnlyPaths must be a list of absolute paths");
    const url = raw["remoteUrl"];
    if (typeof url !== "string" || !new RegExp(`^${this.protocol}://[A-Za-z0-9._@:/-]+$`).test(url)) {
      throw new Error(`policy remoteUrl must be a plain ${this.protocol}:// URL`);
    }
    const home = userInfo().homedir;
    const stateDir = realpathLoose(absPath(raw["stateDir"], "stateDir"));
    if (roots(home).some((r) => r === stateDir || below(r, stateDir))) {
      throw new Error("policy stateDir must lie outside ~/Repos and ~/worktrees");
    }
    const maxCampaigns = raw["maxCampaigns"] as number;
    return {
      version: 1, remoteUrl: url, stateDir, harness: raw["harness"] as string, scenarioRoot: raw["scenarioRoot"] as string,
      path: path as string[], models: models as string[], maxBudgetUsd: budget,
      maxSamples: raw["maxSamples"] as number, maxJobs: raw["maxJobs"] as number,
      maxTimeoutSec: raw["maxTimeoutSec"] as number, maxCallSec: raw["maxCallSec"] as number,
      outputLimitChars: raw["outputLimitChars"] as number, maxCampaigns, maxQueueSec: raw["maxQueueSec"] as number,
      mirror: join(stateDir, "mirror.git"),
      // Each running campaign holds one slot. Slot 0 is the pre-slot broker's
      // single campaign lock, so a broker still running that code in an open
      // session occupies a slot instead of standing outside the cap. The mirror
      // lock serialises git work on the shared mirror and pruning during setup.
      slots: [join(stateDir, "lock"), ...Array.from({ length: maxCampaigns - 1 }, (_, i) => join(stateDir, `slot-${i + 1}`))],
      lock: join(stateDir, "mirror.lock"),
      campaigns: join(stateDir, "campaigns"),
      readOnlyPaths: extra.filter((p) => typeof p !== "string" || lexists(p)).map((p) => canonical(p, home)),
      claudeExecutable: absPath(raw["claudeExecutable"], "claudeExecutable"),
    };
  }

  // ------------------------------------------------------------- processes

  spawn(argv: readonly string[], options: SpawnOptions): ChildProcess {
    return spawn(argv[0] ?? "", argv.slice(1), options);
  }

  /** Start ARGV; throws if it cannot be started. */
  async start(argv: readonly string[], opts: StartOptions = {}): Promise<Proc> {
    const stdio: StdioOptions = [opts.stdin ?? "ignore", opts.stdout ?? "pipe", opts.stderr ?? "pipe", ...(opts.fds ?? [])];
    const child = this.spawn(argv, { stdio, detached: opts.detached ?? false, ...(opts.env ? { env: opts.env } : {}) });
    const proc = new Proc(child, opts.collect ?? true);
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    return proc;
  }

  /** subprocess.run: ARGV to completion; past TIMEOUTSEC it is killed and TimeoutExpired thrown. */
  async run(argv: readonly string[], opts: { env?: Record<string, string>; timeoutSec: number }): Promise<Done> {
    const proc = await this.start(argv, opts.env ? { env: opts.env } : {});
    const code = await proc.wait(opts.timeoutSec * 1000);
    if (code === null) {
      proc.child.kill("SIGKILL");
      await proc.wait();
      throw new TimeoutExpired(argv, opts.timeoutSec);
    }
    return { code, stdout: proc.stdout, stderr: proc.stderr };
  }

  python(policy: PathPolicy): string {
    const found = which("python3", policy.path);
    if (!found) throw new Error("BROKEN safety boundary: not on policy path: python3");
    return found;
  }

  async gitRun(policy: GitPolicy, argv: readonly string[], timeout = 60, protocol = "file"): Promise<Done> {
    // Own process group, killed whole on timeout. Git and its helpers also
    // inherit the mirror lock's fd, so the flock stays held while any of them
    // lives, even past the broker's death. A watchdog that leads the group
    // kills all of it GIT_GRACE_SEC after the broker would have, so a git
    // stalled after the broker died cannot keep the mirror locked. Not
    // coreutils timeout: the uutils one (Ubuntu's default) signals git alone,
    // and git's children kept the lock.
    checkCancel(policy);
    const full = [this.python(policy), "-I", "-S", "-c", GROUP_WATCHDOG, String(timeout + GIT_GRACE_SEC),
      "git", ...GIT_OVERRIDES, ...argv];
    const proc = await this.start(full, { env: gitEnv(policy, protocol), detached: true, fds: mirrorFds(policy) });
    const code = await proc.wait(timeout * 1000);
    if (code === null) {
      proc.signalGroup("SIGKILL");
      await proc.wait();
      throw new TimeoutExpired(["git", ...argv], timeout);
    }
    return { code, stdout: proc.stdout, stderr: proc.stderr };
  }

  git(policy: GitPolicy, argv: readonly string[], timeout = 60): Promise<Done> {
    return this.gitRun(policy, [`--git-dir=${policy.mirror}`, ...argv], timeout);
  }

  // ------------------------------------------------------------- mirror and refs

  async updateMirror(policy: Policy): Promise<void> {
    const state = privateDir(policy.stateDir);
    privateDir(join(state, "home"));
    writeFileSync(join(state, "gitconfig"), "[safe]\n\tbareRepository = explicit\n");
    if (!existsSync(policy.mirror)) {
      const init = await this.gitRun(policy, ["init", "--quiet", "--bare", "--template=", policy.mirror]);
      if (init.code !== 0) throw new Error(`could not create the mirror: ${init.stderr.trim().slice(0, 300)}`);
    }
    let fetch: Done;
    try {
      fetch = await this.gitRun(policy, [`--git-dir=${policy.mirror}`, "fetch", "--quiet", "--prune", "--no-tags",
        "--no-recurse-submodules", policy.remoteUrl, "+refs/heads/*:refs/remotes/origin/*"], 300, remoteProtocol(policy));
    } catch (e) {
      if (!(e instanceof TimeoutExpired)) throw e;
      fetch = { code: 124, stdout: "", stderr: "timed out" };
    }
    // Fail closed: stale refs must never stand in for what origin holds now.
    if (fetch.code !== 0) throw new Error(`git fetch ${policy.remoteUrl} failed: ${fetch.stderr.trim().slice(0, 300)}`);
  }

  async resolve(policy: Policy, ref: string): Promise<string> {
    if (SHA_RE.test(ref)) {
      if ((await this.git(policy, ["cat-file", "-e", `${ref}^{commit}`])).code !== 0) {
        throw new Error(`${ref} is not a commit on origin (after fetch)`);
      }
      const held = await this.git(policy, ["branch", "-r", "--contains", ref]);
      if (held.code !== 0 || !held.stdout.trim()) throw new Error(`${ref} is not reachable from any origin branch; push it first`);
      return ref;
    }
    const out = await this.git(policy, ["rev-parse", "--verify", "--quiet", `refs/remotes/${ref}^{commit}`]);
    if (out.code !== 0) throw new Error(`${ref} does not exist on origin (after fetch)`);
    return out.stdout.trim();
  }

  /** A fresh checkout of SHA at DEST: the harness stages arms with `git archive`, so it
   * must sit in a repository, and the config repo's own working tree never runs. */
  async checkoutHarness(policy: Policy, sha: string, dest: string): Promise<string> {
    if ((await this.git(policy, ["cat-file", "-e", `${sha}:${policy.harness}`])).code !== 0) {
      throw new Error(`BROKEN safety boundary: origin/master has no ${policy.harness}`);
    }
    for (const argv of [["clone", "--quiet", "--shared", "--no-checkout", "--template=", policy.mirror, dest],
      ["-C", dest, "checkout", "--quiet", "--detach", sha]]) {
      const done = await this.gitRun(policy, argv, 120);
      if (done.code !== 0) throw new Error(`could not check out the harness at ${sha}: ${done.stderr.trim().slice(0, 300)}`);
    }
    return join(dest, policy.harness);
  }

  async extractScenarios(policy: Policy, sha: string, dest: string): Promise<void> {
    mkdirSync(dest, { mode: 0o700 });
    checkCancel(policy);
    const archive = await this.start(["git", ...GIT_OVERRIDES, `--git-dir=${policy.mirror}`, "archive", sha, "--",
      policy.scenarioRoot], { env: gitEnv(policy, "file"), stderr: "ignore", fds: mirrorFds(policy), collect: false });
    const out = archive.child.stdout;
    // The archive must be gone before the caller frees the mirror lock, on every path.
    try {
      const tar = await this.start(["tar", "-xf", "-", "-C", dest], { env: runEnv(policy), stdin: "pipe" });
      tar.child.stdin?.on("error", () => { /* tar stopped reading; its status says why */ });
      if (out && tar.child.stdin) out.pipe(tar.child.stdin);
      const code = await tar.wait(this.tarTimeoutSec * 1000);
      if (code === null) {
        tar.child.kill("SIGKILL");
        await tar.wait();
        throw new TimeoutExpired(["tar", "-xf", "-", "-C", dest], this.tarTimeoutSec);
      }
      out?.unpipe();
      out?.destroy();
      const archived = await archive.wait(120_000);
      if (archived === null) throw new TimeoutExpired(["git", "archive", sha], 120);
      if (archived !== 0 || code !== 0) throw new Error(`could not extract ${policy.scenarioRoot} from ${sha}`);
    } finally {
      out?.unpipe();
      out?.destroy();
      if (archive.running) {
        archive.child.kill("SIGKILL");
        await archive.wait();
      }
    }
  }

  // ------------------------------------------------------------- the unit

  supervised(argv: readonly string[], policy: Policy, campaign: string, runtime: number): string[] {
    const names = ["setpriv", "bash", "env", "stat", "systemd-run", "systemctl", "python3"] as const;
    const tools = Object.fromEntries(names.map((n) => [n, which(n, policy.path)])) as Record<(typeof names)[number], string | null>;
    const missing = names.filter((n) => !tools[n]);
    if (missing.length) throw new Error(`BROKEN safety boundary: not on policy path: ${missing.join(", ")}`);
    const tool = (n: (typeof names)[number]): string => tools[n] ?? "";
    const unit = UNIT_PREFIX + basename(campaign);
    const start = [tool("systemd-run"), "--user", `--unit=${unit}`, "--wait", "--collect", "--expand-environment=no",
      ...unitProperties(policy, campaign, runtime).flatMap((prop) => ["-p", prop])];
    const env = Object.entries(runEnv(policy)).map(([k, v]) => `${k}=${v}`);
    return [tool("setpriv"), "--pdeathsig", "TERM", "--", tool("bash"), "-c", SUPERVISOR,
      "agent-e2e-supervisor", unit, tool("systemctl"),
      ...start, "--", tool("env"), "-i", ...env,
      tool("bash"), "-c", VERIFY_THEN_EXEC, "agent-e2e-broker",
      ...verifyBindsArgs(tool("stat"), policy.readOnlyPaths),
      tool("python3"), "-I", "-c", SCOPE_ABSTRACT_SOCKETS, ...argv];
  }

  launch(argv: readonly string[], env: Record<string, string>, lockFd: number): Promise<Proc> {
    return this.start(argv, { env, detached: true, fds: [lockFd] });
  }

  async runArgv(proc: Proc, timeoutS: number, signal?: AbortSignal): Promise<[number, string, string]> {
    const cancel = (): void => proc.signalGroup("SIGTERM");
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (await proc.wait(timeoutS * 1000) !== null) return [await proc.wait(), proc.stdout, proc.stderr];
      proc.signalGroup("SIGTERM");
      if (await proc.wait(10_000) === null) {
        proc.signalGroup("SIGKILL");
        await proc.wait();
      }
      return [124, proc.stdout, `${proc.stderr}\n${TAG} harness exceeded ${timeoutS}s; stopped`];
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  // ------------------------------------------------------------- redaction and scrub

  /** The scanner on the policy path. Every campaign needs it: its runs and its
   * response are redacted with it, and without it neither can be. */
  secretRedact(policy: PathPolicy): string {
    const cli = which(SECRET_REDACT, policy.path);
    if (!cli) throw new Error(`BROKEN safety boundary: ${SECRET_REDACT} is not on the policy path`);
    return cli;
  }

  /** BODY with every secret redacted, by one CLI call. Throws ScanError on any fault. */
  async redact(body: string, cli: string): Promise<string> {
    if (cpLength(body) > MAX_SCAN_CHARS) throw new ScanError(`the output is past the ${MAX_SCAN_CHARS}-character scan limit`);
    let proc: Proc;
    try {
      proc = await this.start([cli], { stdin: "pipe" });
    } catch (e) {
      throw new ScanError(`${cli} could not run: ${strerror(e)}`);
    }
    proc.child.stdin?.on("error", () => { /* reported by the exit status */ });
    proc.child.stdin?.end(JSON.stringify({ texts: [body], timeout: REDACT_TIMEOUT }));
    const code = await proc.wait((REDACT_TIMEOUT + 1) * 1000);
    if (code === null) {
      proc.child.kill("SIGKILL");
      await proc.wait();
      throw new ScanError(`${cli} did not finish in ${(REDACT_TIMEOUT + 1).toFixed(1)}s`);
    }
    if (code !== 0) throw new ScanError(`${cli} exited ${code}: ${proc.stderr.trim().slice(-300)}`);
    let texts: unknown;
    try {
      texts = (JSON.parse(proc.stdout) as { texts?: unknown }).texts;
    } catch {
      throw new ScanError(`${cli} wrote no readable result`);
    }
    if (!Array.isArray(texts) || texts.length !== 1 || typeof texts[0] !== "string") {
      throw new ScanError(texts === undefined ? `${cli} wrote no readable result` : `${cli} returned a result of the wrong shape`);
    }
    return texts[0];
  }

  /** Strip account material from every run dir under RUNS. The unit is
   * SIGKILLed on cancel and RuntimeMaxSec, which skips the harness's own
   * per-run scrub. Redaction is required: a file it cannot scan is withheld.
   * Returns an error report, or "" when clean; never throws. The report names
   * at most SCRUB_REPORT_LINES entries: it leads the tool response, so an
   * unbounded one would push the verdicts past the cut. */
  async scrubRuns(policy: PathPolicy, runs: string): Promise<string> {
    if (!lexists(runs)) return ""; // a link planted here is scrub's to refuse
    let done: Done;
    try {
      if ((lstatSync(runs).mode & 0o7777) === 0) setDirMode(runs, 0o700); // locked by a scrub that died
      done = await this.run([this.python(policy), "-I", this.scrubber, "scrub", "--require-redaction", runs],
        { env: { PATH: policy.path.join(":"), LANG: "C.UTF-8" }, timeoutSec: this.scrubTimeoutSec });
    } catch (e) {
      // Killed mid-walk, the scrub leaves files it never reached readable and
      // unscanned. Lock RUNS until a later scrub gets through it.
      let locked: string;
      try {
        setDirMode(runs, 0);
        locked = "locked (mode 000) until a later scrub completes";
      } catch (lockErr) {
        locked = `and could not be locked: ${message(lockErr)}`;
      }
      return `${TAG} scrub of ${runs} failed: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}; ${locked}`;
    }
    if (done.code === 0) return "";
    let lines = splitLines(done.stderr.trim());
    if (lines.length > SCRUB_REPORT_LINES) {
      lines = [...lines.slice(0, SCRUB_REPORT_LINES), `... ${lines.length - SCRUB_REPORT_LINES} more; \`scrub ${runs}\` lists them all`];
    }
    return `${TAG} scrub of ${runs} incomplete (exit ${done.code}):\n` + lines.join("\n");
  }

  /** UNIT's ActiveState. Throws when systemd cannot be asked. */
  async unitState(policy: PathPolicy, unit: string): Promise<string> {
    const systemctl = which("systemctl", policy.path);
    if (!systemctl) throw new Error("systemctl is not on the policy path");
    const p = await this.run([systemctl, "--user", "show", "-p", "ActiveState", "--value", `${unit}.service`],
      { env: managerEnv(policy), timeoutSec: 30 });
    if (p.code !== 0) throw new Error(`systemctl exit ${p.code}: ${p.stderr.trim()}`);
    return p.stdout.trim();
  }

  /** Redact the unit's harness.out and harness.err, which sit outside runs/ but
   * inside the Read-allowed tree and carry each verdict's reason. Only once the
   * unit has stopped: it appends to them. A log that cannot be scanned is
   * withheld. Returns an error report, or ""; never throws. */
  async redactLogs(policy: PathPolicy, campaign: string): Promise<string> {
    const errors: string[] = [];
    for (const name of LOGS) {
      const path = join(campaign, name);
      let fd: number;
      try {
        fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
      } catch (e) {
        if (errno(e) !== "ENOENT") errors.push(`${path}: not scanned: ${message(e)}`);
        continue;
      }
      try {
        const size = fstatSync(fd).size;
        let text: string | null = null;
        if (size <= LOG_SCAN_BYTES) {
          const buf = Buffer.alloc(size);
          let got = 0;
          while (got < size) {
            const n = readSync(fd, buf, got, size - got, got);
            if (n === 0) break;
            got += n;
          }
          text = buf.subarray(0, got).toString("utf8");
        }
        let clean: string;
        try {
          if (text === null) throw new ScanError(`${size} bytes is past the scan limit`);
          clean = await this.redact(text, this.secretRedact(policy));
        } catch (e) {
          clean = `${TAG} withheld: not scanned for secrets: ${message(e)}\n`;
          errors.push(`${path}: withheld, not scanned: ${message(e)}`);
        }
        if (clean !== text) {
          ftruncateSync(fd, 0);
          const out = Buffer.from(clean);
          writeSync(fd, out, 0, out.length, 0);
        }
      } catch (e) {
        errors.push(`${path}: could not redact: ${message(e)}`);
      } finally {
        closeSync(fd);
      }
    }
    return errors.length ? `${TAG} logs of ${basename(campaign)}:\n` + errors.join("\n") : "";
  }

  /** Scrub CAMPAIGN, whose unit systemd has said is stopped, and mark it when
   * clean. Left dirty, it is scrubbed again by every sweep, but only its first
   * report is given in full: after that it costs each response one line. */
  async scrubStopped(policy: PathPolicy, campaign: string): Promise<string> {
    const report = [await this.scrubRuns(policy, join(campaign, "out/runs")), await this.redactLogs(policy, campaign)]
      .filter((r) => r).join("\n");
    if (!report) return mark(campaign, SCRUBBED_MARK);
    if (lexists(join(campaign, REPORTED_MARK))) {
      return `${TAG} ${join(campaign, "out/runs")} still incomplete, as reported before; \`scrub\` it after fixing what blocks it`;
    }
    return [report, mark(campaign, REPORTED_MARK)].filter((p) => p).join("\n");
  }

  /** Post-unit scrub of CAMPAIGN. Asks systemd first: a unit that outlived the
   * broker's wait can still write, so a scrub that ran before the unit was
   * known stopped proves nothing. Such a campaign is scrubbed best-effort and
   * left unmarked for the sweep. */
  async scrubAfterUnit(policy: PathPolicy, campaign: string): Promise<string> {
    let state: string | null;
    let why: string;
    try {
      state = await this.unitState(policy, UNIT_PREFIX + basename(campaign));
      why = `unit for ${basename(campaign)} still ${state || "unknown"}`;
    } catch (e) {
      state = null;
      why = `cannot ask systemd about ${basename(campaign)}: ${message(e)}`;
    }
    if (state === "inactive" || state === "failed") return this.scrubStopped(policy, campaign);
    const report = await this.scrubRuns(policy, join(campaign, "out/runs"));
    return [report, `${TAG} ${why}; left for the sweep`].filter((p) => p).join("\n");
  }

  /** Scrub every campaign whose unit ran and has stopped, once. A broker that
   * exits mid-campaign takes its unit down (pdeathsig) before its own post-unit
   * scrub runs; the next campaign on any broker catches it here. A campaign
   * with no runs/ yet is still in setup, so it is left unmarked. */
  async scrubSettled(policy: PathPolicy, campaigns: string, skip: string): Promise<string> {
    const reports: string[] = [];
    for (const entry of readdirSync(campaigns, { withFileTypes: true })) {
      const campaign = join(campaigns, entry.name);
      if (campaign === skip || !entry.isDirectory() || lexists(join(campaign, SCRUBBED_MARK))
          || !lexists(join(campaign, "out/runs"))) continue;
      let state: string;
      try {
        state = await this.unitState(policy, UNIT_PREFIX + entry.name);
      } catch (e) {
        reports.push(`${TAG} sweep stopped: cannot ask systemd about ${entry.name}: ${message(e)}`);
        break;
      }
      if (state !== "inactive" && state !== "failed") continue;
      const report = await this.scrubStopped(policy, campaign);
      if (report) reports.push(report);
    }
    return reports.join("\n");
  }

  prune(campaigns: string): void {
    const cutoff = Date.now() - RETAIN_SEC * 1000;
    for (const entry of readdirSync(campaigns, { withFileTypes: true })) {
      const path = join(campaigns, entry.name);
      if (entry.isDirectory() && lstatSync(path).mtimeMs < cutoff) {
        unlockTree(path);
        rmtree(path);
      }
    }
  }

  // ------------------------------------------------------------- locks

  openLock(path: string): number {
    return openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  }

  /** flock(FD, LOCK_EX | LOCK_NB): true when taken, false when another holds it. */
  async tryLock(fd: number, policy: PathPolicy): Promise<boolean> {
    const flock = which("flock", policy.path);
    if (!flock) throw new Error("BROKEN safety boundary: not on policy path: flock");
    const p = await this.start([flock, "-x", "-n", "-E", "75", "3"], { env: { LANG: "C.UTF-8" }, stdout: "ignore", fds: [fd] });
    const code = await p.wait();
    if (code === 0) return true;
    if (code === 75) return false;
    throw new Error(`flock exit ${code}: ${p.stderr.trim()}`);
  }

  /** Poll PATHS until one locks, the request is cancelled, or DEADLINE passes.
   * Polling is not first-come-first-served: a later caller may win a freed lock. */
  async acquire(policy: PathPolicy, paths: readonly string[], deadline: number, signal: AbortSignal | undefined,
    what: string, busy: string): Promise<number> {
    for (;;) {
      for (const path of paths) {
        const fd = this.openLock(path);
        let taken: boolean;
        try {
          taken = await this.tryLock(fd, policy);
        } catch (e) {
          closeSync(fd);
          throw e;
        }
        if (taken) return fd;
        closeSync(fd);
      }
      if (signal?.aborted) throw new Error(`cancelled while waiting for ${what}`);
      if (performance.now() >= deadline) throw new Error(busy);
      await sleepMs(this.slotPollSec * 1000);
    }
  }

  /** A free campaign slot's locked fd. The fd goes to the supervisor, so the
   * slot frees only once the unit stops. */
  acquireSlot(policy: Policy, signal: AbortSignal | undefined, deadline: number): Promise<number> {
    return this.acquire(policy, policy.slots, deadline, signal, "a campaign slot",
      `all ${policy.slots.length} agent-e2e campaign slots stayed busy for ${policy.maxQueueSec}s; try again later`);
  }

  // ------------------------------------------------------------- the tool

  async toolRun(args: unknown, signal?: AbortSignal): Promise<string> {
    const policy = this.loadPolicy(this.loadConfig());
    const req = validateRequest(args, policy);
    const exe = policy.claudeExecutable;
    try {
      accessSync(exe, constants.X_OK);
    } catch {
      throw new Error(`BROKEN safety boundary: claude is not executable: ${exe}`);
    }
    const redactor = this.secretRedact(policy);
    privateDir(policy.stateDir);
    // One deadline bounds every wait before the run: slot, then mirror lock.
    const deadline = performance.now() + policy.maxQueueSec * 1000;
    const lock = await this.acquireSlot(policy, signal, deadline);
    let campaign = "";
    let master = "", old = "", neu = "", swept = "", scrubbed = "", stdout = "", stderr = "";
    let rc: number;
    try {
      let proc: Proc;
      try {
        const mirror = await this.acquire(policy, [policy.lock], deadline, signal, "the mirror lock",
          `the agent-e2e mirror lock stayed busy past the ${policy.maxQueueSec}s queue limit; try again later`);
        // Git children inherit the mirror lock; each checks for a cancel first.
        policy.mirrorFd = mirror;
        policy.signal = signal;
        let supervised: string[];
        try {
          await this.updateMirror(policy);
          master = await this.resolve(policy, "origin/master");
          old = await this.resolve(policy, req.old_ref);
          neu = await this.resolve(policy, req.new_ref);
          const scenRel = `${policy.scenarioRoot}/${req.scenario}`;
          for (const name of RUN_FILES) {
            if ((await this.git(policy, ["cat-file", "-e", `${neu}:${scenRel}/${name}`])).code !== 0) {
              throw new Error(`${req.new_ref} has no ${scenRel}/${name}`);
            }
          }
          checkCancel(policy); // before the local, unbounded prune
          const campaigns = privateDir(policy.campaigns);
          this.prune(campaigns);
          const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
          campaign = mkdtempSync(join(campaigns, `${stamp}-${req.scenario}-${neu.slice(0, 8)}-`));
          mkdirSync(join(campaign, "out"), { mode: 0o700 });
          for (const name of LOGS) {
            closeSync(openSync(join(campaign, name),
              constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
          }
          await this.extractScenarios(policy, neu, join(campaign, "scenarios"));
          const harness = await this.checkoutHarness(policy, master, join(campaign, "harness"));
          checkCancel(policy); // a cancel during the last git starts no unit
          const argv = [this.python(policy), "-I", harness, "run", join(campaign, "scenarios", scenRel),
            "--arm", `old=${old}`, "--arm", `new=${neu}`, "--n", String(req.n), "--jobs", String(req.jobs),
            "--model", req.model, "--budget", formatG(req.budget), "--timeout", String(req.timeout),
            "--out", join(campaign, "out/runs"), "--claude", exe];
          supervised = this.supervised(argv, policy, campaign, req.callTimeout);
        } finally {
          delete policy.mirrorFd;
          delete policy.signal;
          closeSync(mirror);
        }
        // Outside the mirror lock: no other campaign's setup waits on it.
        swept = await this.scrubSettled(policy, policy.campaigns, campaign);
        proc = await this.launch(supervised, managerEnv(policy), lock);
      } catch (e) {
        // Nothing ran yet: the whole campaign dir goes, not only the harness.
        if (campaign) rmtree(campaign);
        throw e;
      }
      let client: string;
      try {
        [rc, , client] = await this.runArgv(proc, req.callTimeout + 60, signal);
        stdout = readBeneath(campaign, "harness.out");
        stderr = readBeneath(campaign, "harness.err");
      } finally {
        scrubbed = await this.scrubAfterUnit(policy, campaign);
        rmtree(join(campaign, "harness"));
      }
      stderr = [stderr.trimEnd(), client.trim()].filter((p) => p).join("\n");
    } finally {
      closeSync(lock);
    }
    const out = join(campaign, "out");
    // First, so a response cut at outputLimitChars still carries it.
    const scrubReport = scrubSection(scrubbed, swept);
    const header = `agent-e2e campaign \`${req.scenario}\` model=${req.model} n=${req.n} jobs=${req.jobs} `
      + `budget=$${formatG(req.budget)} timeout=${req.timeout}s\n`
      + (scrubReport ? `${scrubReport}\n` : "")
      + `harness = origin/master = ${master}\n`
      + `old = ${req.old_ref} = ${old}\nnew = ${req.new_ref} = ${neu}\n`
      + `output: ${out}\n`;
    let body = [header, stdout.trimEnd(), "--- per run ---", reportVerdicts(out, req.scenario, req.n),
      ...(stderr.trim() ? ["--- stderr ---", cpTail(stderr.trimEnd(), 4000)] : []),
      `--- harness exit ${rc} ---`].join("\n");
    try {
      body = await this.redact(body, redactor);
    } catch (e) {
      if (!(e instanceof ScanError)) throw e;
      return `${TAG} response withheld: the secret scan failed (${e.message}); runs: ${out}`; // fail closed
    }
    const limit = policy.outputLimitChars;
    return cpLength(body) <= limit ? body : cpHead(body, limit) + `\n${TAG} output truncated; see ${out}`;
  }
}

// ----------------------------------------------------------------- MCP

const DESCRIPTION = "Runs one agent-config e2e scenario (tests/agent-e2e/<scenario> from new_ref) "
  + "through scripts/agent-e2e/agent_e2e.py with a real headless Claude agent, arm "
  + "old=old_ref vs arm new=new_ref, outside the caller's sandbox. Refs must be on origin "
  + "(origin/<branch> or a pushed 40-hex commit). Up to maxCampaigns campaigns run at "
  + "once; when every slot is busy the call waits for one to free (up to maxQueueSec, "
  + "not strictly first-come-first-served), then blocks until the run is done (about an hour at "
  + "most after setup). Returns the harness summary table, every run's "
  + "verdict and final.txt, and the output directory holding transcripts. Every PASS, "
  + "FAIL and INCONCLUSIVE is reported; nothing is retried.";

export function createServer(broker: Broker = new Broker()): McpServer {
  const server = new McpServer({ name: "agent-e2e-broker", version: "1.0.0" });
  server.registerTool(
    "run",
    {
      description: DESCRIPTION,
      inputSchema: z.strictObject({
        scenario: z.string().describe("Directory name under tests/agent-e2e."),
        old_ref: z.string().describe("Baseline config, e.g. origin/master."),
        new_ref: z.string().describe("Candidate config, e.g. origin/feat/x."),
        model: z.string().describe("Model alias for the agent under test."),
        n: z.int().optional().describe("Samples per arm (default 1)."),
        jobs: z.int().optional().describe("Parallel runs (default 1)."),
        budget_usd: z.number().optional().describe("Per-run --max-budget-usd cap."),
        timeout_sec: z.int().optional().describe("Per-run timeout in seconds."),
      }),
    },
    async (args, ctx) => {
      try {
        return { content: [{ type: "text", text: await broker.toolRun(args, ctx.mcpReq.signal) }] };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: `ERROR: ${message(e)}` }] };
      }
    },
  );
  return server;
}

if (import.meta.main) serveStdio(() => createServer());
