// Host-side, Klaffat-specific app runner over stdio MCP.
//
// One tool, klaffat_app, drives fixed Klaffat workflows from a proven linked
// worktree: a transient, hardened `systemd-run --user` unit for app, e2e and
// claude_design_export, or the installed real-calendar launcher. Every argv is
// built here from tracked policy (config.json beside this file) and validated
// run state; the caller only picks an operation, a mode and a worktree.
//
// Run state lives in a private 0700 state root, one 0600 JSON file per run.
// Lifecycle transitions serialize across MCP processes with flock(2) on lock
// files there, taken through the policy's flock executable on a descriptor
// this process holds (Node has no flock), so they also exclude older runners.
//
// Several helpers mirror Python semantics on purpose (str.splitlines, \s,
// IGNORECASE folding, json.dumps): this server replaced a Python one whose
// outputs, state files and refusals callers already depend on.
import { McpServer, SdkError, SdkErrorCode } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync, closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, unlinkSync, writeSync, type Stats,
} from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { constants as osConstants, userInfo } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as z from "zod/v4";

const MAX_LOG_LINES = 1000;
const MAX_OUTPUT_CHARS = 60_000;
const MAX_TIMEOUT_MS = 3_600_000;
const MAX_STATUS_WAIT_S = 600;
const STATUS_POLL_S = 2;

export const RUNNER_DIR = realpathSync(dirname(fileURLToPath(import.meta.url)));
const CONFIG_PATH = `${RUNNER_DIR}/config.json`;

export const PATH_KEYS = [
  "worktreeRoot", "klaffatPrimary", "stateRoot", "nixExecutable", "bashExecutable", "flockExecutable",
  "systemdRunExecutable", "systemctlExecutable", "journalctlExecutable", "realCalendarExecutable", "userBusSocket",
] as const;
const EXECUTABLE_KEYS = [
  "nixExecutable", "bashExecutable", "flockExecutable", "systemdRunExecutable", "systemctlExecutable",
  "journalctlExecutable", "realCalendarExecutable",
] as const;
export const POLICY_KEYS: ReadonlySet<string> = new Set([
  "version", "allowedOrigins", "unitPrefix", "commandTimeoutMs", "realStartTimeoutMs", "maxLogLines", "maxOutputChars",
  ...PATH_KEYS,
]);
const OPERATIONS = ["start", "status", "logs", "http_get", "stop", "current"] as const;
const MODES = ["app", "e2e", "claude_design_export", "real_calendar"] as const;
// "cancelled" is reserved: no code path writes it, because a cancelled request
// suppresses its response rather than settling the run. It stays so `settled`
// keeps treating it as terminal if that ever changes.
const PHASES = ["accepted", "active", "running", "succeeded", "failed", "stopped", "cancelled"] as const;
const STATE_KEYS: ReadonlySet<string> = new Set([
  "version", "run_id", "mode", "worktree_path", "unit_name", "created_at", "phase", "exit_code", "url", "artifact_path",
]);
export const READY_MARKER = "klaffat-app-runner: holding app";

export type Operation = (typeof OPERATIONS)[number];
export type Mode = (typeof MODES)[number];
export type Phase = (typeof PHASES)[number];

export interface Policy {
  version: 1;
  worktreeRoot: string;
  klaffatPrimary: string;
  allowedOrigins: readonly string[];
  stateRoot: string;
  nixExecutable: string;
  bashExecutable: string;
  flockExecutable: string;
  systemdRunExecutable: string;
  systemctlExecutable: string;
  journalctlExecutable: string;
  realCalendarExecutable: string;
  userBusSocket: string;
  unitPrefix: string;
  commandTimeoutMs: number;
  realStartTimeoutMs: number;
  maxLogLines: number;
  maxOutputChars: number;
}

export interface Request {
  operation: Operation;
  mode?: Mode;
  worktree_path?: string;
  spec?: string;
  run_id?: string;
  wait_s?: number;
  tail_lines?: number;
  path?: string;
}

export interface RunState {
  version: 1;
  run_id: string;
  mode: Mode;
  worktree_path: string;
  unit_name: string | null;
  created_at: string;
  phase: Phase;
  exit_code: number | null;
  url: string | null;
  artifact_path: string | null;
}

/** A refusal or failure the caller sees as `ERROR: <message>`. */
export class Refusal extends Error {}
function refuse(message: string): never {
  throw new Refusal(message);
}

// ---------------------------------------------------------------- Python-compatible text

// Python's str \s (str.isspace): JS \s lacks \x1c-\x1f and \x85, and adds \ufeff.
const PY_WS = "\\t\\n\\v\\f\\r \\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const WS = `[${PY_WS}]`;
const NON_WS = `[^${PY_WS}]`;
// Python's \w for str patterns.
const WORD = "[\\p{L}\\p{N}_]";
// Python's IGNORECASE also folds İ and ı onto i, which JS's /iu does not.
const ci = (word: string): string => word.replace(/i/g, "[iıİ]");

const STRIP = new RegExp(`^${WS}+|${WS}+$`, "gu");
const RSTRIP = new RegExp(`${WS}+$`, "u");
const pyStrip = (s: string): string => s.replace(STRIP, "");
const pyRstrip = (s: string): string => s.replace(RSTRIP, "");
/** str.splitlines(). */
function splitlines(s: string): string[] {
  const parts = s.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (parts.at(-1) === "") parts.pop();
  return parts;
}
/** Text-mode reads translate \r\n and \r to \n, as Python's universal newlines did. */
const universalNewlines = (s: string): string => s.replace(/\r\n?/g, "\n");
/** len() and slicing count code points, not UTF-16 units. */
function cpLen(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}
const cpSlice = (s: string, end: number): string => Array.from(s).slice(0, Math.max(0, end)).join("");
const strictUtf8 = (bytes: Uint8Array): string => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
const lossyUtf8 = (bytes: Uint8Array): string => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
/** json.dumps(value, sort_keys=True) with ensure_ascii, compact or default separators. */
function pyDumps(value: Json, compact = false): string {
  const [item, pair] = compact ? [",", ":"] : [", ", ": "];
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  }
  if (Array.isArray(value)) return `[${value.map((v) => pyDumps(v, compact)).join(item)}]`;
  return `{${Object.keys(value).sort().map((k) => `${pyDumps(k)}${pair}${pyDumps(value[k] ?? null, compact)}`).join(item)}}`;
}

/** A JSON number written with a fraction or exponent: Python's float, never an int. */
class JsonFloat {
  readonly value: number;
  constructor(value: number) { this.value = value; }
}
/** JSON.parse that keeps Python's int/float distinction, so 1.0 is not the integer 1. */
export function parseJson(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && /[.eE]/.test(context?.source ?? "") ? new JsonFloat(value) : value);
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof JsonFloat);
const own = (o: Record<string, unknown>, key: string): unknown => (Object.hasOwn(o, key) ? o[key] : undefined);

// ---------------------------------------------------------------- paths, as os.path / pathlib saw them

const isAbs = (p: string): boolean => p.startsWith("/");
const rootOf = (p: string): string => (p.startsWith("//") && !p.startsWith("///") ? "//" : p.startsWith("/") ? "/" : "");
/** os.path.normpath. */
function normpath(p: string): string {
  if (p === "") return ".";
  const initial = rootOf(p);
  const out: string[] = [];
  for (const comp of p.split("/")) {
    if (comp === "" || comp === ".") continue;
    if (comp !== ".." || (initial === "" && out.length === 0) || out.at(-1) === "..") out.push(comp);
    else if (out.length > 0) out.pop();
  }
  return initial + out.join("/") || ".";
}
/** str(pathlib.PurePosixPath(p)): drops empty and "." components, keeps "..". */
const purePath = (p: string): string => rootOf(p) + p.split("/").filter((c) => c !== "" && c !== ".").join("/") || ".";
const parts = (p: string): string[] => p.split("/").filter((c) => c !== "" && c !== ".");
function parentOf(p: string): string {
  const i = p.lastIndexOf("/");
  if (i < 0) return ".";
  const head = p.slice(0, i);
  return /^\/*$/.test(head) ? rootOf(p) : head;
}
const nameOf = (p: string): string => (/^\/*$/.test(p) ? "" : p.slice(p.lastIndexOf("/") + 1));
const join = (base: string, ...rest: string[]): string => (base.endsWith("/") ? base : `${base}/`) + rest.join("/");

const uid = (): number => process.getuid?.() ?? refuse("this host has no POSIX user ids");
const errno = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const mode = (s: Stats): number => s.mode & 0o7777;
function lstatOrNull(p: string): Stats | null {
  try { return lstatSync(p); } catch { return null; }
}
const isSymlink = (p: string): boolean => lstatOrNull(p)?.isSymbolicLink() ?? false;
function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}
function exists(p: string): boolean {
  try { statSync(p); return true; } catch { return false; }
}
function realpathOrNull(p: string): string | null {
  try { return realpathSync(p); } catch { return null; }
}
const hex8 = (): string => randomBytes(8).toString("hex");
const CREATE_EXCL = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  for (let off = 0; off < bytes.length;) off += writeSync(fd, bytes, off);
}

// ---------------------------------------------------------------- policy

/** Validate the complete tracked policy; unknown or missing keys reject. */
export function loadPolicy(config: unknown): Policy {
  if (!isObject(config) || Object.keys(config).length !== 1 || !Object.hasOwn(config, "appRunner")) {
    refuse("app-runner config must contain exactly appRunner");
  }
  const raw = config["appRunner"];
  if (!isObject(raw)) refuse("appRunner policy must be an object");
  const missing = [...POLICY_KEYS].filter((k) => !Object.hasOwn(raw, k)).sort();
  if (missing.length > 0) refuse(`appRunner policy is missing required keys: ${missing.join(", ")}`);
  const unknown = Object.keys(raw).filter((k) => !POLICY_KEYS.has(k)).sort();
  if (unknown.length > 0) refuse(`appRunner policy contains unknown keys: ${unknown.join(", ")}`);
  if (!isInt(raw["version"]) || raw["version"] !== 1) refuse("appRunner version must be exactly 1");

  const paths: Record<string, string> = {};
  for (const key of PATH_KEYS) {
    let value = raw[key];
    if (key === "userBusSocket" && typeof value === "string" && (value === "%t" || value.startsWith("%t/"))) {
      value = `/run/user/${uid()}${value.slice(2)}`;
    }
    if (typeof value !== "string" || !value || !isAbs(value)) refuse(`appRunner ${key} must be an absolute path`);
    paths[key] = purePath(normpath(value));
  }

  const origins = raw["allowedOrigins"];
  if (
    !Array.isArray(origins) || origins.length === 0 || origins.some((v) => typeof v !== "string" || !v)
    || new Set(origins).size !== origins.length
  ) refuse("appRunner allowedOrigins must be a non-empty unique string list");

  const bounded: Record<string, number> = {};
  for (const [key, maximum] of [
    ["commandTimeoutMs", MAX_TIMEOUT_MS], ["realStartTimeoutMs", MAX_TIMEOUT_MS],
    ["maxLogLines", MAX_LOG_LINES], ["maxOutputChars", MAX_OUTPUT_CHARS],
  ] as const) {
    const value = raw[key];
    if (!isInt(value) || value < 1 || value > maximum) refuse(`appRunner ${key} must be an integer from 1 to ${maximum}`);
    bounded[key] = value;
  }
  const prefix = raw["unitPrefix"];
  if (typeof prefix !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,63})$/.test(prefix)) {
    refuse("appRunner unitPrefix must be 1-64 lowercase letters, digits, or hyphens");
  }
  return { version: 1, ...paths, allowedOrigins: [...(origins as string[])], unitPrefix: prefix, ...bounded } as unknown as Policy;
}

// ---------------------------------------------------------------- request

const RUN_ID = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{16}$/;
const TIMESTAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
// Origin-relative path plus optional query: RFC 3986 characters only, no
// fragment, whitespace, or scheme-relative "//host" form.
const HTTP_PATH = /^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*$/;
const LOOPBACK_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):([0-9]{1,5})$/;
const ALLOWED_FIELDS: Record<Operation, ReadonlySet<string>> = {
  start: new Set(["operation", "mode", "worktree_path", "spec"]),
  status: new Set(["operation", "run_id", "wait_s"]),
  logs: new Set(["operation", "run_id", "tail_lines"]),
  http_get: new Set(["operation", "run_id", "path"]),
  stop: new Set(["operation", "run_id"]),
  current: new Set(["operation"]),
};

/** Validate one tool call and reject every field not used by its operation. */
export function validateRequest(args: unknown, policy: Policy): Request {
  if (!isObject(args)) refuse("request arguments must be an object");
  const operation = own(args, "operation");
  if (typeof operation !== "string" || !(OPERATIONS as readonly string[]).includes(operation)) {
    refuse("operation must be start, status, logs, http_get, stop, or current");
  }
  const op = operation as Operation;
  const unexpected = Object.keys(args).filter((k) => !ALLOWED_FIELDS[op].has(k)).sort();
  if (unexpected.length > 0) refuse(`unexpected fields for ${op}: ${unexpected.join(", ")}`);

  const request: Request = { operation: op };
  if (op === "start") {
    const m = own(args, "mode");
    if (typeof m !== "string" || !(MODES as readonly string[]).includes(m)) refuse("start mode is missing or unsupported");
    const rawWorktree = own(args, "worktree_path");
    if (typeof rawWorktree !== "string" || !rawWorktree || rawWorktree.includes("\0") || cpLen(rawWorktree) > 4096 || !isAbs(rawWorktree)) {
      refuse("worktree_path must be a bounded absolute path");
    }
    request.mode = m as Mode;
    request.worktree_path = purePath(normpath(rawWorktree));
    if (Object.hasOwn(args, "spec")) {
      const spec = args["spec"];
      if (m !== "e2e") refuse("spec is accepted only for e2e mode");
      if (typeof spec !== "string" || !spec || spec.includes("\0") || cpLen(spec) > 512) refuse("spec must be a bounded non-empty string");
      request.spec = spec;
    }
    return request;
  }
  if (op === "current") return request;

  const runId = own(args, "run_id");
  if (typeof runId !== "string" || !RUN_ID.test(runId)) refuse("run_id is missing or malformed");
  request.run_id = runId;
  if (op === "logs") {
    const tail = Object.hasOwn(args, "tail_lines") ? args["tail_lines"] : Math.min(200, policy.maxLogLines);
    if (!isInt(tail) || tail < 1 || tail > policy.maxLogLines) refuse(`tail_lines must be an integer from 1 to ${policy.maxLogLines}`);
    request.tail_lines = tail;
  }
  if (op === "status") {
    const wait = Object.hasOwn(args, "wait_s") ? args["wait_s"] : 0;
    if (!isInt(wait) || wait < 0 || wait > MAX_STATUS_WAIT_S) refuse(`wait_s must be an integer from 0 to ${MAX_STATUS_WAIT_S}`);
    request.wait_s = wait;
  }
  if (op === "http_get") {
    const path = Object.hasOwn(args, "path") ? args["path"] : "/";
    if (typeof path !== "string" || cpLen(path) > 2048 || !HTTP_PATH.test(path)) {
      refuse("path must be an origin-relative URL path starting with a single /");
    }
    request.path = path;
  }
  return request;
}

// ---------------------------------------------------------------- worktree proof

/** Read a bounded, current-user-owned regular file without following links. */
function readOwnedRegularText(path: string, label: string, maximum = 1_048_576): string {
  const info = lstatOrNull(path) ?? refuse(`${label} is missing or unreadable`);
  if (!info.isFile() || info.isSymbolicLink()) refuse(`${label} must be a regular non-symlink file`);
  if (info.uid !== uid()) refuse(`${label} must be owned by the current user`);
  if (info.size > maximum) refuse(`${label} exceeds the size limit`);
  try {
    return universalNewlines(strictUtf8(readFileSync(path)));
  } catch {
    refuse(`${label} is unreadable`);
  }
}

const ORIGIN_SECTION = new RegExp(`^\\[${WS}*remote${WS}+"${ci("origin")}"${WS}*\\]$`, "iu");
const URL_ASSIGNMENT = new RegExp(`^url${WS}*=${WS}*(${NON_WS}[^\\n]*?)${WS}*$`, "iu");

/** Read exactly one origin URL from the already-validated common Git dir. */
function originFromCommonConfig(commonDir: string): string {
  const text = readOwnedRegularText(join(commonDir, "config"), "Klaffat Git config");
  let inOrigin = false;
  const origins: string[] = [];
  for (const rawLine of splitlines(text)) {
    const line = pyStrip(rawLine);
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      inOrigin = ORIGIN_SECTION.test(line);
      continue;
    }
    const match = inOrigin ? URL_ASSIGNMENT.exec(line) : null;
    if (match) origins.push(match[1]!);
  }
  if (origins.length !== 1) refuse("Klaffat origin must have exactly one URL");
  return origins[0]!;
}

/** Prove `path` is a canonical linked worktree of the Klaffat primary. */
export function validateWorktree(path: string, policy: Policy): string {
  if (!isAbs(path)) refuse("worktree_path must be absolute");
  const resolved = [policy.worktreeRoot, policy.klaffatPrimary, path].map(realpathOrNull);
  const [root, primary, canonical] = resolved;
  if (root == null || primary == null || canonical == null) refuse("worktree, root, or primary repository does not exist");
  if (root !== policy.worktreeRoot || isSymlink(root) || !isDir(root)) refuse("configured worktree root is not canonical");
  if (primary !== policy.klaffatPrimary || isSymlink(primary) || !isDir(primary)) refuse("configured Klaffat primary is not canonical");
  if (canonical !== path || isSymlink(path) || !isDir(path)) refuse("worktree_path must be a canonical directory, not a symlink");
  if (parentOf(path) !== root || !nameOf(path).startsWith("klaffat-") || nameOf(path) === "klaffat-") {
    refuse("worktree must be an immediate klaffat-* child of the worktree root");
  }

  const primaryGit = join(primary, ".git");
  const primaryGitInfo = lstatOrNull(primaryGit) ?? refuse("Klaffat primary Git directory is missing");
  if (!primaryGitInfo.isDirectory() || primaryGitInfo.isSymbolicLink() || realpathOrNull(primaryGit) !== primaryGit) {
    refuse("Klaffat primary Git directory is unsafe");
  }

  const pointer = readOwnedRegularText(join(path, ".git"), "linked-worktree Git pointer", 4096);
  const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(pointer) ?? refuse("linked-worktree Git pointer is malformed");
  const rawGitdir = purePath(match[1]!);
  if (!isAbs(rawGitdir)) refuse("linked-worktree Git directory must be absolute");
  const gitdir = realpathOrNull(rawGitdir) ?? refuse("linked-worktree Git directory is missing");
  if (gitdir !== rawGitdir || isSymlink(gitdir) || !isDir(gitdir) || parentOf(gitdir) !== join(primaryGit, "worktrees")) {
    refuse("linked-worktree Git directory is outside Klaffat metadata");
  }

  const backValue = pyStrip(readOwnedRegularText(join(gitdir, "gitdir"), "linked-worktree back-pointer", 4096));
  if (!backValue || backValue.includes("\0")) refuse("linked-worktree back-pointer is malformed");
  const backPointer = purePath(backValue);
  const backResolved = realpathOrNull(backPointer) ?? refuse("linked-worktree back-pointer is missing");
  const ownPointer = join(path, ".git");
  if (!isAbs(backPointer) || backPointer !== ownPointer || backResolved !== ownPointer) {
    refuse("linked-worktree back-pointer does not name this worktree");
  }

  const commonValue = pyStrip(readOwnedRegularText(join(gitdir, "commondir"), "Git common-dir pointer", 4096));
  if (!commonValue || commonValue.includes("\0")) refuse("Git common-dir pointer is malformed");
  const candidate = isAbs(commonValue) ? purePath(commonValue) : purePath(join(gitdir, commonValue));
  const commonDir = realpathOrNull(candidate) ?? refuse("Git common directory is missing");
  if (commonDir !== primaryGit) refuse("worktree does not belong to the Klaffat primary repository");

  if (!policy.allowedOrigins.includes(originFromCommonConfig(commonDir))) refuse("Klaffat origin is not policy-approved");
  return path;
}

/** Return the Playwright-relative path for one top-level E2E spec. */
export function validateSpec(worktree: string, rawSpec: unknown): string {
  if (typeof rawSpec !== "string" || !rawSpec || rawSpec.includes("\0")) refuse("spec must be a non-empty string");
  const p = parts(rawSpec);
  const name = p[3] ?? "";
  if (
    isAbs(rawSpec) || p.length !== 4 || p[0] !== "tests" || p[1] !== "e2e" || p[2] !== "tests"
    || name === "." || name === ".." || !/^[A-Za-z0-9][A-Za-z0-9_.-]*\.spec\.ts$/.test(name)
  ) refuse("spec must name one tests/e2e/tests/*.spec.ts file");
  const specRoot = join(worktree, "tests", "e2e", "tests");
  const candidate = join(specRoot, name);
  const rootResolved = realpathOrNull(specRoot);
  const candidateResolved = realpathOrNull(candidate);
  const info = lstatOrNull(candidate);
  if (rootResolved === null || candidateResolved === null || info === null) refuse("selected E2E spec does not exist");
  if (rootResolved !== specRoot || isSymlink(specRoot)) refuse("E2E spec directory is not canonical");
  if (candidateResolved !== candidate || info.isSymbolicLink() || !info.isFile() || info.uid !== uid()) {
    refuse("selected E2E spec must be an owned regular file");
  }
  return `tests/${name}`;
}

// ---------------------------------------------------------------- run state

const utcStamp = (): string => new Date().toISOString().slice(0, 19);
export function newRunId(): string {
  return `${utcStamp().replace(/[-:]/g, "")}Z-${hex8()}`;
}

function ensureStateRoot(policy: Policy): string {
  const root = policy.stateRoot;
  const parent = parentOf(root);
  const resolvedParent = realpathOrNull(parent) ?? refuse("state root parent is missing");
  if (resolvedParent !== parent || isSymlink(parent)) refuse("state root parent is not canonical");
  if (!exists(root) && !isSymlink(root)) {
    try { mkdirSync(root, { mode: 0o700 }); } catch { refuse("could not create private state root"); }
  }
  const info = lstatOrNull(root) ?? refuse("state root is unavailable");
  if (!info.isDirectory() || info.isSymbolicLink() || realpathOrNull(root) !== root || info.uid !== uid() || mode(info) !== 0o700) {
    refuse("state root must be a canonical private 0700 directory");
  }
  return root;
}

function validateState(state: unknown, policy: Policy): RunState {
  if (!isObject(state) || Object.keys(state).length !== STATE_KEYS.size || !Object.keys(state).every((k) => STATE_KEYS.has(k))) {
    refuse("run state schema is invalid");
  }
  if (!isInt(state["version"]) || state["version"] !== 1) refuse("run state schema version is invalid");
  const runId = state["run_id"];
  if (typeof runId !== "string" || !RUN_ID.test(runId)) refuse("run state run_id is invalid");
  const m = state["mode"];
  if (typeof m !== "string" || !(MODES as readonly string[]).includes(m)) refuse("run state mode is invalid");
  const rawWorktree = state["worktree_path"];
  if (typeof rawWorktree !== "string" || rawWorktree.includes("\0") || cpLen(rawWorktree) > 4096) refuse("run state worktree_path is invalid");
  const worktree = purePath(rawWorktree);
  if (!isAbs(worktree) || parentOf(worktree) !== policy.worktreeRoot || !nameOf(worktree).startsWith("klaffat-") || nameOf(worktree) === "klaffat-") {
    refuse("run state worktree_path is outside policy");
  }
  const expectedUnit = m === "real_calendar" ? null : `${policy.unitPrefix}-${runId}`;
  if (state["unit_name"] !== expectedUnit) refuse("run state unit_name does not match its mode and run_id");
  const created = state["created_at"];
  if (typeof created !== "string" || !TIMESTAMP.test(created)) refuse("run state created_at is invalid");
  const phase = state["phase"];
  if (typeof phase !== "string" || !(PHASES as readonly string[]).includes(phase)) refuse("run state phase is invalid");
  const exitCode = state["exit_code"];
  if (exitCode !== null && !isInt(exitCode)) refuse("run state exit_code is invalid");
  for (const key of ["url", "artifact_path"]) {
    const value = state[key];
    if (value !== null && (typeof value !== "string" || !value || value.includes("\0") || cpLen(value) > 4096)) {
      refuse(`run state ${key} is invalid`);
    }
  }
  return state as unknown as RunState;
}

function statePath(runId: string, policy: Policy): string {
  if (!RUN_ID.test(runId)) refuse("run_id is malformed");
  return join(policy.stateRoot, `${runId}.json`);
}

export function writeState(state: RunState, policy: Policy, { create }: { create: boolean }): void {
  validateState(state, policy);
  const root = ensureStateRoot(policy);
  const final = statePath(state.run_id, policy);
  if (!create) readState(state.run_id, policy);
  const payload = `${pyDumps(state as unknown as Json, true)}\n`;
  const temporary = join(root, `.${state.run_id}.${hex8()}.tmp`);
  try {
    const fd = openSync(temporary, CREATE_EXCL, 0o600);
    try {
      writeAll(fd, payload);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (create) {
      try {
        linkSync(temporary, final);
      } catch (e) {
        if (errno(e) === "EEXIST") refuse("run state already exists");
        throw e;
      }
    } else {
      renameSync(temporary, final);
    }
  } catch (e) {
    if (e instanceof Refusal) throw e;
    refuse("could not write run state");
  } finally {
    try { unlinkSync(temporary); } catch { /* already linked or renamed away */ }
  }
}

export function readState(runId: string, policy: Policy): RunState {
  ensureStateRoot(policy);
  const path = statePath(runId, policy);
  let info: Stats;
  try {
    info = lstatSync(path);
  } catch (e) {
    refuse(errno(e) === "ENOENT" ? "unknown run_id" : "run state is unreadable");
  }
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== uid() || mode(info) !== 0o600) {
    refuse("run state must be a private 0600 regular file");
  }
  if (info.size > 16_384) refuse("run state exceeds the size limit");
  let state: unknown;
  try {
    state = parseJson(universalNewlines(strictUtf8(readFileSync(path))));
  } catch {
    refuse("run state is malformed");
  }
  const valid = validateState(state, policy);
  if (valid.run_id !== runId) refuse("run state does not match requested run_id");
  return valid;
}

function initialState(runId: string, m: Mode, worktree: string, policy: Policy): RunState {
  return {
    version: 1,
    run_id: runId,
    mode: m,
    worktree_path: worktree,
    unit_name: m === "real_calendar" ? null : `${policy.unitPrefix}-${runId}`,
    created_at: `${utcStamp()}Z`,
    phase: "accepted",
    exit_code: null,
    url: null,
    artifact_path: null,
  };
}

// ---------------------------------------------------------------- the fixed unit argv

/** Owner rule for the helpers shipped beside this server. A Nix package puts
 * them in the store: root-owned and immutable, which no other local user can
 * replace any more than a file of ours. */
export function shippedHelperOwnerOk(path: string, owner: number, mode: number, self: number): boolean {
  if (owner === self) return true;
  return owner === 0 && path.startsWith("/nix/store/") && (mode & 0o022) === 0;
}

function validatedScript(path: string, label: string, executable: boolean, shipped = false): string {
  const info = lstatOrNull(path);
  const canonical = realpathOrNull(path);
  if (info === null || canonical === null) refuse(`${label} is missing`);
  const ownerOk = shipped ? shippedHelperOwnerOk(canonical, info.uid, info.mode, uid()) : info.uid === uid();
  if (canonical !== path || info.isSymbolicLink() || !info.isFile() || !ownerOk || (executable && (info.mode & 0o100) === 0)) {
    refuse(`${label} must be an owned canonical regular file`);
  }
  return path;
}

/** Per-worktree HOME for units: Cargo/npm caches and E2E artifacts persist
 * across runs and stay readable from the worktree after the unit stops. */
const unitHome = (worktree: string): string => join(worktree, "target", "klaffat-app-runner", "home");

function runtimeName(runId: string): string {
  if (!RUN_ID.test(runId)) refuse("invalid run_id for runtime directory");
  return `k-${runId.slice(-10)}`;
}

/**
 * Map validated state to one fixed launcher argv; never invoke a shell parser.
 *
 * Units share the host network namespace. A user service manager cannot attach
 * the eBPF programs behind IPAddressAllow=/IPAddressDeny=, so those properties
 * would be silently inert; the build also fetches Cargo and npm dependencies.
 * Filesystem, device, kernel, and bus isolation is enforced. The in-unit
 * helpers run on this server's own node, which the Nix wrapper fixes.
 */
export function buildStartArgv(state: RunState, policy: Policy, spec: string | null = null, runnerDir: string = RUNNER_DIR): string[] {
  validateState(state, policy);
  const worktree = purePath(state.worktree_path);
  if (state.mode === "real_calendar") {
    if (spec !== null) refuse("real_calendar does not accept a spec");
    return [policy.realCalendarExecutable, "start", worktree];
  }

  const e2eScript = join(worktree, "scripts", "e2e-run");
  const exportScript = join(worktree, "scripts", "export-claude-design.sh");
  const holdHelper = join(runnerDir, "hold.mts");
  const depsHelper = join(runnerDir, "e2e_deps.mts");
  const sandboxExec = join(runnerDir, "sandbox_exec.mts");
  validatedScript(sandboxExec, "sandbox exec helper", false, true);
  if (state.mode === "app" || state.mode === "e2e") validatedScript(e2eScript, "Klaffat E2E runner", true);
  if (state.mode === "claude_design_export") validatedScript(exportScript, "Claude Design exporter", true);
  if (state.mode === "app") validatedScript(holdHelper, "app hold helper", false, true);
  else validatedScript(depsHelper, "E2E dependency helper", false, true);

  const node = process.execPath;
  const bash = policy.bashExecutable;
  let command: string[];
  if (state.mode === "app") {
    command = [bash, e2eScript, "--command", "--", node, holdHelper];
  } else if (state.mode === "e2e") {
    command = [node, depsHelper, "--", bash, e2eScript];
    if (spec !== null) {
      if (!/^tests\/[A-Za-z0-9][A-Za-z0-9_.-]*\.spec\.ts$/.test(spec)) refuse("internal E2E spec path is malformed");
      command.push("--", spec);
    }
  } else {
    if (spec !== null) refuse("claude_design_export does not accept a spec");
    command = [node, depsHelper, "--", bash, exportScript];
  }

  const home = unitHome(worktree);
  const payload = [node, sandboxExec, home, "--", policy.nixExecutable, "develop", worktree, "--command", ...command];
  const account = userInfo();
  const id = uid();
  const runtime = runtimeName(state.run_id);
  const runtimeDir = join(parentOf(policy.userBusSocket), runtime);
  const fixedPath = `/run/current-system/sw/bin:/etc/profiles/per-user/${account.username}/bin:/usr/bin:/bin`;
  return [
    policy.systemdRunExecutable,
    "--user",
    `--unit=${state.unit_name}`,
    "--quiet",
    "--property=Type=exec",
    "--property=KillMode=control-group",
    "--property=RemainAfterExit=yes",
    "--property=UMask=0077",
    "--property=TimeoutStopSec=30s",
    "--property=NoNewPrivileges=yes",
    "--property=PrivateDevices=yes",
    "--property=PrivateTmp=yes",
    `--property=TemporaryFileSystem=/run/user/${id}:mode=0700,uid=${id},gid=${account.gid}`,
    "--property=ProtectClock=yes",
    "--property=ProtectControlGroups=yes",
    "--property=ProtectHome=tmpfs",
    "--property=ProtectHostname=yes",
    "--property=ProtectKernelLogs=yes",
    "--property=ProtectKernelModules=yes",
    "--property=ProtectKernelTunables=yes",
    "--property=ProtectProc=invisible",
    "--property=ProtectSystem=strict",
    "--property=ProcSubset=pid",
    "--property=RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
    "--property=RestrictRealtime=yes",
    "--property=RestrictSUIDSGID=yes",
    "--property=LockPersonality=yes",
    "--property=CapabilityBoundingSet=",
    "--property=AmbientCapabilities=",
    "--property=SystemCallArchitectures=native",
    `--property=InaccessiblePaths=-/run/user/${id}/bus -/run/user/${id}/systemd -/run/dbus/system_bus_socket -/run/systemd/private`,
    `--property=BindPaths=${worktree}`,
    `--property=BindReadOnlyPaths=${join(policy.klaffatPrimary, ".git")}`,
    `--property=BindReadOnlyPaths=${runnerDir}`,
    `--property=RuntimeDirectory=${runtime}`,
    "--property=RuntimeDirectoryMode=0700",
    "--property=RuntimeDirectoryPreserve=yes",
    `--working-directory=${worktree}`,
    `--setenv=HOME=${home}`,
    `--setenv=USER=${account.username}`,
    `--setenv=LOGNAME=${account.username}`,
    "--setenv=LANG=C.UTF-8",
    `--setenv=PATH=${fixedPath}`,
    `--setenv=XDG_RUNTIME_DIR=${runtimeDir}`,
    "--",
    ...payload,
  ];
}

function hostEnv(policy: Policy): Record<string, string> {
  const account = userInfo();
  return {
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${policy.userBusSocket}`,
    HOME: account.homedir,
    LANG: "C.UTF-8",
    LOGNAME: account.username,
    PATH: `/run/current-system/sw/bin:/etc/profiles/per-user/${account.username}/bin:/usr/bin:/bin`,
    USER: account.username,
    XDG_RUNTIME_DIR: parentOf(policy.userBusSocket),
  };
}

// ---------------------------------------------------------------- cross-process locks

function openLock(name: string, label: string, policy: Policy): number {
  const root = ensureStateRoot(policy);
  let fd: number;
  try {
    fd = openSync(join(root, name), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  } catch {
    refuse(`${label} lock is unavailable`);
  }
  const info = fstatSync(fd);
  if (!info.isFile() || info.uid !== uid() || mode(info) !== 0o600) {
    closeSync(fd);
    refuse(`${label} lock is not private`);
  }
  return fd;
}

/**
 * flock(LOCK_EX) on `fd`, held by this process's open file description: the
 * flock child locks the descriptor it inherits and exits, and the lock lasts
 * until `fd` is closed here (or this process dies). Resolves false only for a
 * non-blocking attempt on a lock someone else holds.
 */
function flock(fd: number, label: string, policy: Policy, wait: boolean): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const args = wait ? ["--exclusive", "3"] : ["--exclusive", "--nonblock", "3"];
    const child = spawn(policy.flockExecutable, args, { stdio: ["ignore", "ignore", "ignore", fd], env: {} });
    child.once("error", () => reject(new Refusal(`${label} lock is unavailable`)));
    child.once("close", (code) => {
      if (code === 0) resolve(true);
      else if (!wait && code === 1) resolve(false);
      else reject(new Refusal(`${label} lock is unavailable`));
    });
  });
}

async function withLock<T>(name: string, label: string, policy: Policy, body: () => T | Promise<T>): Promise<T> {
  const fd = openLock(name, label, policy);
  try {
    await flock(fd, label, policy, true);
    return await body();
  } finally {
    closeSync(fd);
  }
}

const realCalendarLock = <T,>(policy: Policy, body: () => T | Promise<T>): Promise<T> =>
  withLock(".real-calendar.lock", "real-calendar", policy, body);

/** Serialize one run's lifecycle transitions across MCP processes.
 * Lock order: run lock, then the real-calendar lock, then (never blocking) the launch lock. */
function runLock<T>(runId: string, policy: Policy, body: () => T | Promise<T>): Promise<T> {
  statePath(runId, policy); // validates run_id before it names a file
  return withLock(`.${runId}.lock`, "run", policy, body);
}

/** A held launch-lock fd, or null while a real-calendar launcher from any
 * process is still settling. Closing the fd releases it. */
async function tryLaunchLock(policy: Policy): Promise<number | null> {
  const fd = openLock(".real-calendar-launch.lock", "real-calendar launch", policy);
  try {
    if (await flock(fd, "real-calendar launch", policy, false)) return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
  closeSync(fd);
  return null;
}

async function launchSettling(policy: Policy): Promise<boolean> {
  const fd = await tryLaunchLock(policy);
  if (fd === null) return true;
  closeSync(fd);
  return false;
}

// ---------------------------------------------------------------- the real-calendar singleton

const realOwnerPath = (policy: Policy): string => join(policy.stateRoot, ".real-calendar-active");

export function readRealOwner(policy: Policy): string | null {
  ensureStateRoot(policy);
  const path = realOwnerPath(policy);
  let info: Stats;
  try {
    info = lstatSync(path);
  } catch (e) {
    if (errno(e) === "ENOENT") return null;
    refuse("real-calendar owner state is unreadable");
  }
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== uid() || mode(info) !== 0o600 || info.size > 128) {
    refuse("real-calendar owner state is unsafe");
  }
  let owner: string;
  try {
    const bytes = readFileSync(path);
    if (bytes.some((b) => b > 0x7f)) throw new Error("not ASCII");
    owner = pyStrip(universalNewlines(bytes.toString("latin1")));
  } catch {
    refuse("real-calendar owner state is unreadable");
  }
  if (!RUN_ID.test(owner)) refuse("real-calendar owner state is malformed");
  return owner;
}

function writeRealOwner(runId: string, policy: Policy): void {
  if (!RUN_ID.test(runId)) refuse("real-calendar owner run_id is malformed");
  const root = ensureStateRoot(policy);
  const temporary = join(root, `.real-calendar-active.${hex8()}.tmp`);
  try {
    const fd = openSync(temporary, CREATE_EXCL, 0o600);
    try {
      writeAll(fd, `${runId}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, realOwnerPath(policy));
  } catch {
    refuse("could not persist real-calendar owner");
  } finally {
    try { unlinkSync(temporary); } catch { /* renamed away */ }
  }
}

function clearRealOwner(runId: string, policy: Policy): void {
  if (readRealOwner(policy) !== runId) refuse("run is not the active real-calendar owner");
  try {
    unlinkSync(realOwnerPath(policy));
  } catch {
    refuse("could not clear real-calendar owner");
  }
}

/** The persisted handle for the singleton, including cancelled starts. */
export function currentRealState(policy: Policy): Promise<RunState> {
  return realCalendarLock(policy, () => {
    const owner = readRealOwner(policy) ?? refuse("there is no current real-calendar run");
    return readState(owner, policy);
  });
}

function restoreRealOwner(runId: string, prior: string | null, policy: Policy): void {
  if (prior === null) clearRealOwner(runId, policy);
  else writeRealOwner(prior, policy);
}

/** Record a launcher's final result. Caller holds the real-calendar lock. */
function finishRealStart(state: RunState, prior: string | null, priorState: RunState | null, rc: number, policy: Policy): void {
  if (rc !== 0) {
    restoreRealOwner(state.run_id, prior, policy);
    Object.assign(state, { phase: "failed", exit_code: rc });
    writeState(state, policy, { create: false });
    return;
  }
  if (priorState !== null) {
    Object.assign(priorState, { phase: "stopped", exit_code: 0 });
    writeState(priorState, policy, { create: false });
  }
  Object.assign(state, { phase: "active", exit_code: 0, url: "http://localhost:3740" });
  writeState(state, policy, { create: false });
}

/** Reconcile a launcher that outlived its deadline, then release the launch. */
async function settleRealStart(runId: string, prior: string | null, rc: number, policy: Policy, launchFd: number): Promise<void> {
  let fd: number | null = launchFd;
  try {
    await realCalendarLock(policy, () => {
      // Release the launch inside the lock so no caller sees "settling" after
      // the result is recorded.
      try {
        const state = readState(runId, policy);
        if (state.phase !== "accepted" || readRealOwner(policy) !== runId) return;
        const priorState = prior !== null && prior !== runId ? readState(prior, policy) : null;
        finishRealStart(state, prior, priorState, rc, policy);
      } finally {
        closeSync(launchFd);
        fd = null;
      }
    });
  } catch (e) {
    process.stderr.write(`klaffat-app-runner: real-calendar settle failed: ${errorText(e)}\n`);
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

// ---------------------------------------------------------------- lifecycle

export type RunResult = [code: number, stdout: string, stderr: string];
/** Lets a non-interruptible launcher report a result that arrives after its
 * deadline. The runner sets `deferred` and later calls `callback(rc)`. */
export interface Settle { callback: (rc: number) => void; deferred: boolean }
export interface InFlight { cancelled: boolean; interruptible: boolean; proc: ChildProcess | null }
export type Runner = (argv: readonly string[], env: Record<string, string>, timeoutMs: number, rec?: InFlight, settle?: Settle) => Promise<RunResult>;
interface Lifecycle { runner: Runner; rec?: InFlight | undefined }

export const newInFlight = (): InFlight => ({ cancelled: false, interruptible: true, proc: null });

export async function startRun(
  request: Request, policy: Policy, { runner, rec, newRunId: makeRunId = newRunId }: Lifecycle & { newRunId?: () => string },
): Promise<RunState> {
  const worktree = validateWorktree(request.worktree_path ?? refuse("worktree_path must be absolute"), policy);
  const m = request.mode ?? refuse("start mode is missing or unsupported");
  const spec = request.spec === undefined ? null : validateSpec(worktree, request.spec);
  const runId = makeRunId();
  const state = initialState(runId, m, worktree, policy);
  writeState(state, policy, { create: true });
  const argv = buildStartArgv(state, policy, spec);
  const timeout = m === "real_calendar" ? policy.realStartTimeoutMs : policy.commandTimeoutMs;

  if (m === "real_calendar") {
    // Once the trusted singleton launcher begins, killing only its client
    // process can strand a changed system service. Let it reach a definitive
    // result even when the MCP request is cancelled.
    if (rec) rec.interruptible = false;
    return realCalendarLock(policy, async () => {
      const launchFd = await tryLaunchLock(policy);
      if (launchFd === null) {
        Object.assign(state, { phase: "failed", exit_code: null });
        writeState(state, policy, { create: false });
        refuse("a real-calendar start is still settling; poll status");
      }
      let settle: Settle | null = null;
      try {
        const prior = readRealOwner(policy);
        // Validate the existing ownership record before touching the singleton
        // host service: a dangling or tampered marker must not be silently
        // replaced after a new activation.
        const priorState = prior !== null && prior !== runId ? readState(prior, policy) : null;
        const pending: Settle = { deferred: false, callback: (rc) => { void settleRealStart(runId, prior, rc, policy, launchFd); } };
        settle = pending;
        // Claim ownership before the host-side side effect, so a vanished MCP
        // process leaves a recoverable handle instead of an ownerless singleton.
        writeRealOwner(runId, policy);
        let rc: number;
        try {
          [rc] = await runner(argv, hostEnv(policy), timeout, rec, pending);
        } catch (e) {
          restoreRealOwner(runId, prior, policy);
          Object.assign(state, { phase: "failed", exit_code: null });
          writeState(state, policy, { create: false });
          throw e;
        }
        // A launcher that outlived its deadline keeps running, with ownership
        // and the launch lock; the settle callback records its real result.
        if (pending.deferred) return state;
        finishRealStart(state, prior, priorState, rc, policy);
        return state;
      } finally {
        if (settle === null || !settle.deferred) closeSync(launchFd);
      }
    });
  }

  const [rc] = await runner(argv, hostEnv(policy), timeout, rec);
  if (rc !== 0) {
    Object.assign(state, { phase: "failed", exit_code: rc });
    writeState(state, policy, { create: false });
  }
  return state;
}

const SHOWN = new Set(["LoadState", "ActiveState", "SubState", "Result", "ExecMainStatus"]);
function parseSystemdShow(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of splitlines(text)) {
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq);
    if (SHOWN.has(key)) values.set(key, line.slice(eq + 1));
  }
  return values;
}

const lastMatch = (re: RegExp, text: string): string | undefined => [...text.matchAll(re)].at(-1)?.[1];
// Line-anchored as Python's re.MULTILINE: only \n starts or ends a line.
const APP_URL = /(?<![^\n])application: (http:\/\/127\.0\.0\.1:[0-9]{1,5})(?![^\n])/g;
const FAILURE_ARTIFACTS = new RegExp(`(?<![^\\n])failure artifacts: (/${NON_WS}+)(?![^\\n])`, "gu");
const BUNDLE = new RegExp(`(?<![^\\n])bundle: (/${NON_WS}+)(?![^\\n])`, "gu");

function applyLogDiscovery(state: RunState, logs: string): void {
  const url = lastMatch(APP_URL, logs);
  if (url !== undefined) state.url = url;
  const artifact = lastMatch(BUNDLE, logs) ?? lastMatch(FAILURE_ARTIFACTS, logs);
  if (artifact !== undefined) state.artifact_path = artifact;
}

const journalArgv = (state: RunState, policy: Policy, lines: number): string[] => [
  policy.journalctlExecutable, "--user", `--unit=${state.unit_name}.service`, "--no-pager", "--output=cat", `--lines=${lines}`,
];

/** re.escape as Python 3.7+ writes it. */
const pyReEscape = (s: string): string => s.replace(/[()[\]{}?*+\-|^$\\.&~# \t\n\r\v\f]/g, "\\$&");

/** Only the lifecycle lines, from the whole unit journal: a cold Cargo build
 * pushes the early `application:` line far out of any fixed tail. */
const discoveryArgv = (state: RunState, policy: Policy): string[] => [
  policy.journalctlExecutable, "--user", `--unit=${state.unit_name}.service`, "--no-pager", "--output=cat",
  "--case-sensitive=yes", `--grep=^(application: |failure artifacts: |bundle: |${pyReEscape(READY_MARKER)}$)`,
];

/** Hold the run lock from read to write: a concurrent stop must not be
 * overwritten by a snapshot taken before it. */
export function statusRun(runId: string, policy: Policy, { runner, rec }: Lifecycle): Promise<RunState> {
  return runLock(runId, policy, () => statusLocked(runId, policy, runner, rec));
}

async function statusLocked(runId: string, policy: Policy, runner: Runner, rec: InFlight | undefined): Promise<RunState> {
  const state = readState(runId, policy);
  if (state.phase === "stopped") return state;
  if (state.mode === "real_calendar") {
    return realCalendarLock(policy, async () => {
      // A deferred start settles under this lock alone; re-read so its result
      // is not overwritten by the snapshot taken above.
      const current = readState(runId, policy);
      if (readRealOwner(policy) !== runId) {
        // A failed start already released ownership; keep its result.
        if (current.phase !== "failed") {
          Object.assign(current, { phase: "stopped", exit_code: 0 });
          writeState(current, policy, { create: false });
        }
        return current;
      }
      if (current.phase === "accepted" && await launchSettling(policy)) return current;
      const [rc] = await runner([policy.realCalendarExecutable, "status"], hostEnv(policy), policy.commandTimeoutMs, rec);
      Object.assign(current, rc === 0
        ? { phase: "active", exit_code: 0, url: "http://localhost:3740" }
        : { phase: "failed", exit_code: rc });
      writeState(current, policy, { create: false });
      return current;
    });
  }

  const showArgv = [
    policy.systemctlExecutable, "--user", "show", `${state.unit_name}.service`,
    "--property=LoadState", "--property=ActiveState", "--property=SubState", "--property=Result", "--property=ExecMainStatus",
  ];
  const [rc, stdout] = await runner(showArgv, hostEnv(policy), policy.commandTimeoutMs, rec);
  const values = parseSystemdShow(stdout);
  const load = values.get("LoadState");
  if (rc !== 0 || load === undefined || load === "not-found") {
    Object.assign(state, { phase: "failed", exit_code: rc !== 0 ? rc : state.exit_code });
    writeState(state, policy, { create: false });
    return state;
  }
  // journalctl --grep exits 1 when nothing matched yet; the output is empty then.
  const [, logs] = await runner(discoveryArgv(state, policy), hostEnv(policy), policy.commandTimeoutMs, rec);
  applyLogDiscovery(state, logs);
  const active = values.get("ActiveState");
  const sub = values.get("SubState");
  const result = values.get("Result");
  const rawStatus = values.get("ExecMainStatus") ?? "";
  const status = /^[0-9]+$/.test(rawStatus) ? Number(rawStatus) : null;
  if (active === "active" && sub === "running") {
    const appReady = state.mode !== "app" || splitlines(logs).includes(READY_MARKER);
    Object.assign(state, { phase: appReady ? "running" : "accepted", exit_code: null });
  } else if (active === "active" && sub === "exited" && result === "success" && status === 0) {
    Object.assign(state, { phase: "succeeded", exit_code: 0 });
  } else if (active === "failed" || (result !== undefined && result !== "success")) {
    Object.assign(state, { phase: "failed", exit_code: status });
  } else if (active === "activating") {
    Object.assign(state, { phase: "accepted", exit_code: null });
  } else {
    Object.assign(state, { phase: "stopped", exit_code: status });
  }
  writeState(state, policy, { create: false });
  return state;
}

/** True once a caller waiting on status has something to act on. */
function settled(state: RunState): boolean {
  if (["succeeded", "failed", "stopped", "cancelled", "active"].includes(state.phase)) return true;
  return state.mode === "app" && state.phase === "running";
}

const sleepSeconds = (s: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, s * 1000));

/** Poll status until the run settles, wait_s elapses, or the call is cancelled. */
export async function awaitStatus(
  runId: string, policy: Policy,
  { waitS, runner, rec, sleep = sleepSeconds }: Lifecycle & { waitS: number; sleep?: (s: number) => Promise<void> },
): Promise<RunState> {
  const deadline = performance.now() + waitS * 1000;
  for (;;) {
    const state = await statusRun(runId, policy, { runner, rec });
    if (settled(state) || performance.now() >= deadline || rec?.cancelled === true) return state;
    await sleep(STATUS_POLL_S);
  }
}

export function stopRun(runId: string, policy: Policy, { runner, rec }: Lifecycle): Promise<RunState> {
  return runLock(runId, policy, () => stopLocked(runId, policy, runner, rec));
}

async function stopLocked(runId: string, policy: Policy, runner: Runner, rec: InFlight | undefined): Promise<RunState> {
  const state = readState(runId, policy);
  if (state.phase === "stopped") return state;
  if (state.mode === "real_calendar") {
    await realCalendarLock(policy, async () => {
      if (readRealOwner(policy) !== runId) refuse("run is not the active real-calendar owner");
      if (await launchSettling(policy)) refuse("real-calendar start is still settling; poll status, then stop");
      const [rc] = await runner([policy.realCalendarExecutable, "stop"], hostEnv(policy), policy.commandTimeoutMs, rec);
      if (rc !== 0) refuse(`real-calendar stop failed with exit ${rc}`);
      clearRealOwner(runId, policy);
    });
  } else {
    const unit = `${state.unit_name}.service`;
    const [rc] = await runner([policy.systemctlExecutable, "--user", "stop", unit], hostEnv(policy), policy.commandTimeoutMs, rec);
    if (rc !== 0) refuse(`unit stop failed with exit ${rc}`);
    // A stopped app exits 143 and a failed one-shot stays loaded as failed;
    // unload either so no unit outlives its run. Its journal remains for logs.
    // Exit 1 only means the unit was not in a failed state.
    await runner([policy.systemctlExecutable, "--user", "reset-failed", unit], hostEnv(policy), policy.commandTimeoutMs, rec);
    cleanupRuntimeDir(state, policy);
  }
  // A finished one-shot run keeps the exit code it finished with.
  const finished = state.phase === "succeeded" || state.phase === "failed";
  Object.assign(state, { phase: "stopped", exit_code: finished ? state.exit_code : 0 });
  writeState(state, policy, { create: false });
  return state;
}

function cleanupRuntimeDir(state: RunState, policy: Policy): void {
  const root = parentOf(policy.userBusSocket);
  const path = join(root, runtimeName(state.run_id));
  let info: Stats;
  try {
    info = lstatSync(path);
  } catch (e) {
    if (errno(e) === "ENOENT") return;
    refuse("unit runtime cleanup inspection failed");
  }
  if (parentOf(path) !== root || info.isSymbolicLink() || !info.isDirectory() || info.uid !== uid()) {
    refuse("refusing unsafe unit runtime cleanup");
  }
  try {
    rmSync(path, { recursive: true });
  } catch {
    refuse("unit runtime cleanup failed");
  }
}

// ---------------------------------------------------------------- redaction

const HEADER_SECRET = new RegExp(
  `(?<![^\\n])(${WS}*(?:${ci("authorization|proxy-authorization|cookie|set-cookie")})${WS}*:${WS}*)[^\\n]*`, "giu");
const ASSIGNMENT_SECRET = new RegExp(
  `(?<!${WORD})((?:${ci("KLAFFAT_(?:GOOGLE|MS)_CLIENT_(?:ID|SECRET)|(?:ACCESS|REFRESH|ID)_TOKEN|CLIENT_(?:ID|SECRET)|AUTHORIZATION_CODE")})${WS}*=${WS}*)(${NON_WS}+)`,
  "giu");
const JSON_SECRET = new RegExp(
  `("(?:${ci("access_token|refresh_token|id_token|client_secret|client_id|authorization_code|authorization|cookie|password|secret|code|state|token")})"${WS}*:${WS}*")([^"]*)("|$)`,
  "giu");
const QUERY_SECRET = new RegExp(
  `([?&](?:${ci("code|state|token|access_token|refresh_token|id_token")})=)([^&#${PY_WS}"'<>\\\\]+)`, "giu");
const CAPABILITY_PATH = new RegExp(`(/(?:p|${ci("edit|admin")})/)([^/?#${PY_WS}]+)`, "giu");
const TEXT_TYPES = new RegExp(
  `^(?:text/|application/(?:json|xml|javascript|[a-zıİ0-9.+-]*\\+(?:json|xml))(?!${WORD}))`, "iu");

const marker = (kind: string): string => `[REDACTED:${kind}]`;

export function redactOutput(text: string): string {
  return text
    .replace(HEADER_SECRET, `$1${marker("HEADER")}`)
    .replace(ASSIGNMENT_SECRET, `$1${marker("ASSIGNMENT")}`)
    .replace(JSON_SECRET, `$1${marker("JSON")}$3`)
    .replace(QUERY_SECRET, `$1${marker("QUERY")}`)
    .replace(CAPABILITY_PATH, `$1${marker("CAPABILITY")}`);
}

export function safeOutput(text: unknown, policy: Policy): string {
  if (typeof text !== "string") refuse("process output is not text");
  const safe = pyRstrip(redactOutput(text));
  const limit = policy.maxOutputChars;
  const truncated = "\n[output truncated]";
  if (cpLen(safe) <= limit) return safe;
  // No room to say "truncated" without breaking the bound; the bound wins.
  return limit > truncated.length ? cpSlice(safe, limit - truncated.length) + truncated : cpSlice(safe, limit);
}

export async function logsRun(runId: string, policy: Policy, { tailLines, runner, rec }: Lifecycle & { tailLines: number }): Promise<string> {
  if (!isInt(tailLines) || tailLines < 1 || tailLines > policy.maxLogLines) refuse("tail_lines is outside policy");
  const state = readState(runId, policy);
  const argv = state.mode === "real_calendar" ? [policy.realCalendarExecutable, "status"] : journalArgv(state, policy, tailLines);
  const [rc, stdout, stderr] = await runner(argv, hostEnv(policy), policy.commandTimeoutMs, rec);
  const out: string[] = [];
  if (stdout) out.push(pyRstrip(stdout));
  // On success journalctl's stderr carries only journal-file housekeeping notes.
  if (stderr && rc !== 0) out.push(pyRstrip(stderr));
  if (rc !== 0) out.push(`exit=${rc}`);
  return safeOutput(splitlines(out.join("\n")).slice(-tailLines).join("\n"), policy);
}

// ---------------------------------------------------------------- http_get

export interface HttpResult { status: number; content_type: string; location: string | null; truncated: boolean; body: string }

/** The exception name urllib would have raised for a failure before any response. */
function requestFailureName(e: unknown, connected: boolean, timedOut: boolean): string {
  if (timedOut) return connected ? "TimeoutError" : "URLError";
  if (!connected) return "URLError";
  return errno(e) === "ECONNRESET" ? "RemoteDisconnected" : "ConnectionError";
}

/**
 * GET one path from the run's own recorded loopback origin.
 *
 * The origin comes only from runner state, never from the caller, and the
 * request uses no proxy and follows no redirect, so this reaches nothing but
 * the app the run started. Sandboxed agents without loopback networking use it
 * to see the app.
 */
export async function httpGet(runId: string, path: string, policy: Policy): Promise<HttpResult> {
  const state = readState(runId, policy);
  const origin = state.url;
  if ((state.phase !== "running" && state.phase !== "active") || origin === null) {
    refuse("run has no ready app; poll status until phase is running");
  }
  const match = LOOPBACK_ORIGIN.exec(origin) ?? refuse("run URL is not a loopback origin");
  const limit = policy.maxOutputChars;
  const timeoutMs = policy.commandTimeoutMs;
  const { res, body } = await new Promise<{ res: IncomingMessage; body: Buffer }>((resolve, reject) => {
    let connected = false;
    let timedOut = false;
    let answered = false;
    const req = httpRequest({
      host: match[1], port: Number(match[2]), path, method: "GET", agent: false,
      headers: { "Accept-Encoding": "identity" }, timeout: timeoutMs,
    });
    req.on("socket", (socket) => socket.once("connect", () => { connected = true; }));
    req.on("timeout", () => { timedOut = true; req.destroy(new Error("timed out")); });
    req.on("error", (e) => {
      if (answered) reject(e);
      else reject(new Refusal(`app request failed (${requestFailureName(e, connected, timedOut)}); check status and logs`));
    });
    // 3xx (not followed), 4xx and 5xx are answers, not failures.
    req.on("response", (response) => {
      answered = true;
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        resolve({ res: response, body: Buffer.concat(chunks).subarray(0, limit + 1) });
        req.destroy();
      };
      response.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size > limit) finish();
      });
      response.on("end", finish);
      response.on("error", (e) => { if (!done) reject(e); });
    });
    req.end();
  });
  const contentType = res.headers["content-type"] ?? "";
  const location = res.headers.location;
  // Redact each field as raw text, before JSON escaping hides quotes and line
  // starts from the matchers; the serialized object is never rescanned.
  const kept = body.subarray(0, limit);
  return {
    status: res.statusCode ?? 0,
    content_type: redactOutput(contentType),
    location: location === undefined ? null : redactOutput(location),
    truncated: body.length > limit,
    body: TEXT_TYPES.test(contentType)
      ? redactOutput(lossyUtf8(kept))
      : `[${kept.length} bytes of ${contentType || "untyped"} content omitted]`,
  };
}

/** Serialize an already-redacted http_get result within the output bound,
 * shortening the body rather than cutting the serialized object. */
export function httpOutput(result: HttpResult, policy: Policy): string {
  const limit = policy.maxOutputChars;
  const current = { ...result };
  for (;;) {
    const text = pyDumps(current as unknown as Json);
    const overshoot = text.length - limit;
    if (overshoot <= 0) return text;
    if (!current.body) refuse("maxOutputChars is too small for an http_get result");
    // Each removed character shortens the JSON by at least one.
    current.body = cpSlice(current.body, cpLen(current.body) - overshoot);
    current.truncated = true;
  }
}

// ---------------------------------------------------------------- processes

function terminateGroup(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

export function onCancelled(rec: InFlight): void {
  rec.cancelled = true;
  if (rec.proc !== null && rec.interruptible) terminateGroup(rec.proc);
}

const PYTHON_OS_ERRORS: Record<string, string> = {
  ENOENT: "FileNotFoundError", EACCES: "PermissionError", EPERM: "PermissionError",
  ENOTDIR: "NotADirectoryError", EISDIR: "IsADirectoryError",
};

function decodeOutput(chunks: Buffer[]): string {
  return universalNewlines(lossyUtf8(Buffer.concat(chunks)));
}

/** Run one fixed argv in its own session with exactly `env`, bounded by `timeoutMs`. */
export async function runArgv(argv: readonly string[], env: Record<string, string>, timeoutMs: number, rec?: InFlight, settle?: Settle): Promise<RunResult> {
  if (rec && rec.cancelled && rec.interruptible) return [130, "", "request cancelled before process start"];
  const [file, ...args] = argv;
  if (file === undefined) refuse("could not start fixed launcher: IndexError");
  let child: ChildProcess;
  try {
    child = spawn(file, args, { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  } catch {
    refuse("could not start fixed launcher: ValueError");
  }
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout?.on("data", (c: Buffer) => out.push(c));
  child.stderr?.on("data", (c: Buffer) => err.push(c));
  const closed = new Promise<number>((resolve) => child.once("close", (code, signal) => {
    resolve(code ?? -(signal ? osConstants.signals[signal] : 0));
  }));
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  } catch (e) {
    refuse(`could not start fixed launcher: ${PYTHON_OS_ERRORS[errno(e) ?? ""] ?? "OSError"}`);
  }
  child.on("error", () => { /* a failed kill of an exited child */ });
  if (rec) {
    rec.proc = child;
    if (rec.cancelled && rec.interruptible) terminateGroup(child);
  }
  const deadline = (ms: number): { done: Promise<"timeout">; clear: () => void } => {
    let timer: NodeJS.Timeout | undefined;
    const done = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), ms); });
    return { done, clear: () => clearTimeout(timer) };
  };

  const first = deadline(timeoutMs);
  const outcome = await Promise.race([closed, first.done]);
  first.clear();
  if (outcome !== "timeout") return [outcome, decodeOutput(out), decodeOutput(err)];
  if (rec && !rec.interruptible) {
    if (settle) {
      settle.deferred = true;
      void closed.then((rc) => settle.callback(rc));
    }
    return [124, "", "trusted launcher exceeded its deadline and was allowed to settle"];
  }
  terminateGroup(child);
  const grace = deadline(2000);
  const after = await Promise.race([closed, grace.done]);
  grace.clear();
  if (after === "timeout") {
    terminateGroup(child, "SIGKILL");
    await closed;
  }
  return [124, decodeOutput(out), `${decodeOutput(err)}\nlauncher timed out`];
}

// ---------------------------------------------------------------- the tool

function loadConfig(path: string): unknown {
  let info: Stats;
  let text: string;
  try {
    info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 65_536) refuse("app-runner config must be a bounded regular file");
    text = universalNewlines(strictUtf8(readFileSync(path)));
    return parseJson(text);
  } catch (e) {
    if (e instanceof Refusal) throw e;
    refuse("app-runner config is missing, unreadable, or malformed");
  }
}

function requireFixedExecutables(policy: Policy): void {
  for (const key of EXECUTABLE_KEYS) {
    const resolved = realpathOrNull(policy[key]) ?? refuse(`configured ${key} is unavailable`);
    let executable = false;
    try {
      accessSync(resolved, constants.X_OK);
      executable = statSync(resolved).isFile();
    } catch { /* not executable */ }
    if (!executable) refuse(`configured ${key} is not executable`);
  }
  let socket: Stats;
  try {
    socket = statSync(policy.userBusSocket);
  } catch {
    refuse("configured user bus socket is unavailable");
  }
  if (!socket.isSocket()) refuse("configured user bus socket is not a socket");
}

async function klaffatApp(args: unknown, rec: InFlight, configPath: string, runner: Runner): Promise<string> {
  const policy = loadPolicy(loadConfig(configPath));
  const request = validateRequest(args, policy);
  requireFixedExecutables(policy);
  const runId = request.run_id ?? "";
  switch (request.operation) {
    case "start":
      return safeOutput(pyDumps(await startRun(request, policy, { runner, rec }) as unknown as Json), policy);
    case "current":
      return safeOutput(pyDumps(await currentRealState(policy) as unknown as Json), policy);
    case "status":
      return safeOutput(pyDumps(await awaitStatus(runId, policy, { waitS: request.wait_s ?? 0, runner, rec }) as unknown as Json), policy);
    case "logs":
      return logsRun(runId, policy, { tailLines: request.tail_lines ?? 0, runner, rec });
    case "http_get":
      return httpOutput(await httpGet(runId, request.path ?? "/", policy), policy);
    case "stop":
      return safeOutput(pyDumps(await stopRun(runId, policy, { runner, rec }) as unknown as Json), policy);
  }
}

const DESCRIPTION
  = "Run Klaffat from a linked worktree (/home/jonathan/worktrees/klaffat-*) "
  + "without shell commands. start (mode + worktree_path) returns a run_id "
  + "at once; the build then takes minutes, so call status with wait_s "
  + "(up to 600) until it settles, repeating if needed. Modes: app "
  + "(mock-OAuth app kept running; ready when status phase=running with a "
  + "url), e2e (whole Playwright suite, or one spec "
  + "tests/e2e/tests/<name>.spec.ts; done at phase=succeeded or failed), "
  + "claude_design_export (bundle under target/claude-design), and "
  + "real_calendar (installed real-provider service). logs returns the "
  + "redacted journal tail; http_get fetches a path from a running app "
  + "(no loopback network needed). E2E failure artifacts land under the "
  + "worktree's target/klaffat-app-runner/home. Always stop a run when "
  + "done: it stops the unit and cleans its runtime state. current "
  + "recovers the real_calendar run after a cancelled start.";

const INPUT = z.strictObject({
  operation: z.enum(OPERATIONS).describe(
    "Lifecycle action. start creates a run; status, logs, http_get, and stop require run_id; "
    + "current recovers the singleton real-calendar handle."),
  mode: z.enum(MODES).optional().describe("Required only for start; selects the fixed Klaffat workflow."),
  worktree_path: z.string().optional().describe("Required only for start; absolute path to a linked Klaffat worktree."),
  spec: z.string().optional().describe("Optional only for e2e start; one tests/e2e/tests/*.spec.ts path."),
  run_id: z.string().optional().describe("Required for status, logs, http_get, and stop; use the value returned by start."),
  wait_s: z.int().min(0).max(MAX_STATUS_WAIT_S).optional().describe(
    "Optional only for status; block up to this many seconds until the run settles (app ready, or a one-shot run finished)."),
  path: z.string().optional().describe("Optional only for http_get; origin-relative path such as / or /healthz (default /)."),
  tail_lines: z.int().min(1).max(MAX_LOG_LINES).optional().describe("Optional only for logs; maximum number of redacted lines to return."),
});

/** A client that went away aborts in-flight calls too; like the old runner, let them finish. */
const connectionClosed = (reason: unknown): boolean => reason instanceof SdkError && reason.code === SdkErrorCode.ConnectionClosed;

export interface ServerDeps { configPath?: string; runner?: Runner }

export function createServer({ configPath = CONFIG_PATH, runner = runArgv }: ServerDeps = {}): McpServer {
  const server = new McpServer({ name: "klaffat-app-runner", version: "1.0.0" }, { capabilities: { tools: { listChanged: false } } });
  server.registerTool("klaffat_app", { description: DESCRIPTION, inputSchema: INPUT }, async (args, ctx) => {
    const rec = newInFlight();
    const signal = ctx.mcpReq.signal;
    const onAbort = (): void => { if (!connectionClosed(signal.reason)) onCancelled(rec); };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      return { content: [{ type: "text", text: await klaffatApp(args, rec, configPath, runner) }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: `ERROR: ${errorText(e)}` }] };
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  });
  return server;
}

if (import.meta.main) serveStdio(() => createServer());
