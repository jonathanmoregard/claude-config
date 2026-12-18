// Jobs broker over stdio MCP: long jobs as systemd user units, run under srt.
//
// The caller chooses the command. It runs under Anthropic's sandbox runtime with
// the session's own sandbox policy and cwd the repo, so srt derives the same
// mandatory write denies there as for the session's own Bash; writes are narrowed
// to the repo. The unit around it adds durability and hides home and system
// secrets. The only caller inputs either takes are the repo directory, the slug,
// the runtime bound and the profile name.
//
// Ported from Python; where Python's string, path or JSON handling decides what
// a settings file means, the helpers below reproduce Python's reading of it.
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { spawn } from "node:child_process";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync,
  type Stats, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as z from "zod/v4";

import { canonical, isParent, pyJoin, pyRepr, realpath, VERIFY_BINDS, verifyBindsArgs } from "./broker-paths.mts";

export const RECORDER = join(realpathSync(import.meta.dirname), "..", "..", "scripts", "record-user-unit-failure");
export const SYSTEM_BIN = "/run/current-system/sw/bin";
const PYTHON = `${SYSTEM_BIN}/python3`;
export const SRT = `${SYSTEM_BIN}/srt`;
const SRT_TMPDIR = "/tmp/claude";
const RIPGREP = `${SYSTEM_BIN}/rg`;
// Jobs are a trust tier of their own: they get caches only jobs write and
// nothing more privileged reads, never the host's ~/.cargo (config and
// credentials live there), ~/.cache/uv or ~/.cache/nix (whose gitv3 repos the
// owner's nix runs git in).
const JOB_CACHES = [["CARGO_HOME", "cargo"], ["UV_CACHE_DIR", "uv"], ["npm_config_cache", "npm"],
  ["PIP_CACHE_DIR", "pip"], ["XDG_CACHE_HOME", "xdg"]] as const;
const MANAGED = "/etc/claude-code";
const PROJECT_SETTINGS = [".claude/settings.json", ".claude/settings.local.json"];
// What Claude Code adds to srt's own denies for its cwd, which srt's CLI does
// not (measured, Claude Code 2.1.330 against srt 0.0.81).
const CLAUDE_CODE_CWD_DENIES = [...PROJECT_SETTINGS, ".claude/skills", ".claude/hooks", ".claude/output-styles",
  ".claude/workflows"];
const PREFIX = "claude-job-";
export const PROFILES = ["repo", "nix"] as const;
const MIN_RUNTIME_SEC = 10;
export const DEFAULT_RUNTIME_SEC = 4 * 3600;
export const MAX_RUNTIME_SEC = 6 * 3600;
const MAX_ARGV = 64;
const MAX_ARG_CHARS = 4096;
const DEFAULT_LOG_LINES = 100;
export const MAX_LOG_LINES = 500;
export const MAX_LOG_BYTES = 64 * 1024;
const MAX_WAIT_SEC = 540;
const START_TIMEOUT_SEC = 120;

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const RULE_RE = /^([A-Za-z]+)(?:\(([\s\S]*)\))?$/;
const SLASH_RULE_RE = /^\w+\(\/[^/][^\n]*\)$/;
const SHOW = ["LoadState", "ActiveState", "SubState", "Result", "ExecMainStatus", "ExecMainStartTimestamp",
  "ExecMainExitTimestamp"];

// srt needs what is let through here (measured): inet sockets and its own
// network namespace for the domain-allowlisted proxy that replaces
// PrivateNetwork=, user/mnt/pid namespaces and @mount for bubblewrap, and a
// /proc it can mount, which ProtectKernelTunables=, ProtectKernelLogs= and
// ProtectHostname= each prevent.
const HARDENING = [
  "ProtectSystem=strict", "ProtectHome=tmpfs", "PrivateTmp=yes", "PrivateUsers=self",
  "NoNewPrivileges=yes", "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK",
  "SystemCallFilter=@system-service @mount", "SystemCallErrorNumber=EPERM", "PrivatePIDs=yes",
  "RestrictNamespaces=user mnt pid net", "PrivateIPC=yes", "PrivateDevices=yes",
  "ProtectKernelModules=yes", "ProtectControlGroups=yes", "ProtectClock=yes",
  "LockPersonality=yes", "RestrictRealtime=yes", "RestrictSUIDSGID=yes",
  "CapabilityBoundingSet=",
];
const HIDDEN = ["/run/github-app", "/run/dbus", "/run/nscd", "/run/agenix", "/run/agenix.d", "/run/secrets"];

// Under PrivatePIDs this shell is PID 1 and cannot die of SIGTERM, so a stop
// (systemctl stop, logout, TimeoutStartSec) exits 143, which the unit counts as
// a clean stop (SuccessExitStatus=143); the job's own 143 is reported as 1.
//
// srt hands the job TMPDIR=/tmp/claude and leaves creating it to its caller;
// the first argument is that directory, here in the unit's private /tmp.
export const WRAPPER = String.raw`
stopping=
trap stopping=1 TERM
refuse() { echo "MARKER_FAILED rc=125"; exit 125; }
if ! mkdir -p -m 0700 -- "$1"; then refuse; fi
shift
` + VERIFY_BINDS + String.raw`
"$@"
rc=$?
if [ -n "$stopping" ]; then echo "MARKER_FAILED stopped rc=$rc"; exit 143; fi
if [ "$rc" = 0 ]; then echo MARKER_OK; else echo "MARKER_FAILED rc=$rc"; fi
if [ "$rc" = 143 ]; then exit 1; fi
exit "$rc"
`;

type Dict = Record<string, unknown>;
type Profile = (typeof PROFILES)[number];
/** [settings file, must exist] */
export type Source = readonly [string, boolean];
export type Sources = (home: string, configDir: string) => readonly Source[];

export interface SrtPolicy {
  network: Dict;
  filesystem: { denyRead: string[]; allowRead: unknown; allowWrite: string[]; denyWrite: string[] };
  ripgrep: { command: string };
}

export interface Job {
  unit: string;
  repo: string;
  ident: string;
  readonly: [string, string][];
  argv: string[];
  runtime: number;
  profile: Profile;
  policy: SrtPolicy;
}

// Python semantics the settings and log handling depend on.
const PY_WS = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_STRIP_RE = new RegExp(`^[${PY_WS}]+|[${PY_WS}]+$`, "g");
const pyStrip = (s: string): string => s.replace(PY_STRIP_RE, "");
function pySplitlines(s: string): string[] {
  const lines = s.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}
const head = (s: string, n: number): string => [...s].slice(0, n).join("");
const isDict = (v: unknown): v is Dict => typeof v === "object" && v !== null && !Array.isArray(v);
const pyFalsy = (v: unknown): boolean => v === undefined || v === null || v === false || v === 0 || v === ""
  || (Array.isArray(v) && v.length === 0) || (isDict(v) && Object.keys(v).length === 0);
const pyOr = (v: unknown): unknown => pyFalsy(v) ? {} : v;
const has = (d: Dict, key: string): boolean => Object.hasOwn(d, key);
const get = (d: Dict, key: string, fallback?: unknown): unknown => has(d, key) && d[key] !== undefined ? d[key] : fallback;
const errno = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;
const message = (e: unknown): string => e instanceof Error ? e.message : String(e);
/** UTF-8 that refuses what Python's strict decoder refuses, a leading BOM kept as Python keeps it. */
const strictText = (b: Uint8Array): string => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);

function fields(args: unknown, allowed: readonly string[]): Dict {
  if (!isDict(args)) throw new Error("arguments must be an object");
  const unexpected = Object.keys(args).filter((k) => !allowed.includes(k)).sort();
  if (unexpected.length > 0) throw new Error(`unexpected fields: ${unexpected.join(", ")}`);
  return args;
}

function int(args: Dict, key: string, fallback: number, low: number, high: number): number {
  const value = get(args, key, fallback);
  if (typeof value !== "number" || !Number.isInteger(value) || value < low || value > high) {
    throw new Error(`${key} must be an integer between ${low} and ${high}`);
  }
  return value;
}

export function unitName(slug: unknown): string {
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
    throw new Error("slug must be 1-48 of [A-Za-z0-9_-], starting alphanumeric");
  }
  return PREFIX + slug;
}

export const logPath = (home: string, unit: string): string => join(home, ".local/state/claude-jobs", `${unit}.log`);
export const policyPath = (home: string, unit: string): string => join(home, ".local/state/claude-jobs", `${unit}.srt.json`);

export function jobCaches(home: string): Record<string, string> {
  return Object.fromEntries(JOB_CACHES.map(([v, name]) => [v, join(home, ".cache/claude-jobs", name)]));
}

function gitdirPointer(gitfile: string): string | null {
  let text: string;
  try {
    text = strictText(readFileSync(gitfile));
  } catch {
    return null;
  }
  // Python read it in text mode: universal newlines, MAX_ARG_CHARS characters.
  const match = /^gitdir: ([^\n]+)\n?$/.exec([...text.replace(/\r\n?/g, "\n")].slice(0, MAX_ARG_CHARS).join(""));
  return match?.[1] === undefined ? null : realpath(pyJoin(dirname(gitfile), match[1]));
}

function commonDir(gitdir: string): string {
  try {
    return realpath(pyJoin(gitdir, pyStrip(strictText(readFileSync(join(gitdir, "commondir"))))));
  } catch {
    return gitdir;
  }
}

// A worktree's git dir outside the repo is hidden with the rest of home, so it
// is bound read-only for git to read; srt never lets it be written.
function outsideGitDirs(repo: string, home: string): [string, string][] {
  let file = false;
  try { file = statSync(join(repo, ".git")).isFile(); } catch { /* not there */ }
  const gitdir = file ? gitdirPointer(join(repo, ".git")) : null;
  if (gitdir === null) return [];
  const found = new Map<string, [string, string]>();
  for (const p of new Set([gitdir, commonDir(gitdir)])) {
    if (isParent(repo, p)) continue;
    const pair = canonical(p, home, "dir", true);
    found.set(pair.join("\0"), pair);
  }
  const sorted = [...found.values()].sort(([a, i], [b, j]) => a < b ? -1 : a > b ? 1 : i < j ? -1 : i > j ? 1 : 0);
  return sorted.filter(([p]) => !sorted.some(([q]) => isParent(q, p)));
}

/** (file, must exist) for each settings file Claude Code merges for this user;
 * the repo's own .claude/settings*.json are never trusted here. */
export function settingsSources(_home: string, configDir: string): Source[] {
  const dropins = join(MANAGED, "managed-settings.d");
  let extra: string[] = [];
  try {
    extra = readdirSync(dropins).filter((n) => extname(n) === ".json").sort().map((n) => join(dropins, n));
  } catch (e) {
    if (errno(e) !== "ENOENT") throw new Error(`cannot list ${dropins}: ${message(e)}`);
  }
  return [[join(configDir, "settings.json"), true], [join(MANAGED, "managed-settings.json"), false],
    ...extra.map((p): Source => [p, true])];
}

function readSettings(path: string, required: boolean): Dict | null {
  let settings: unknown;
  try {
    settings = JSON.parse(strictText(readFileSync(path)));
  } catch (e) {
    if (errno(e) === "ENOENT") {
      if (required) throw new Error(`${path} is missing; no job runs without the session's sandbox policy`);
      return null;
    }
    throw new Error(`cannot read ${path}: ${message(e)}`);
  }
  if (!isDict(settings)) throw new Error(`${path} is not a settings object`);
  return settings;
}

// Claude Code's own reading of a rule's path when it builds its sandbox.
function rulePath(content: string, settingsDir: string, repo: string, home: string): string {
  if (content.includes("\\")) throw new Error(`rule path ${pyRepr(content)} has an escape this broker does not translate`);
  if (content.startsWith("//")) return content.slice(1);
  if (content.startsWith("/")) return pyJoin(settingsDir, content.slice(1));
  if (content === "~" || content.startsWith("~/")) return pyJoin(home, content.slice(2));
  return pyJoin(repo, content);
}

interface SessionPolicy {
  sandbox: Dict;
  denyRead: string[];
  denyWrite: string[];
  deniedDomains: string[];
}

/** A block Python read as `x or {}`: anything else that is not an object refuses. */
function block(v: unknown, what: string): Dict {
  const b = pyOr(v);
  if (!isDict(b)) throw new Error(`${what} is not an object`);
  return b;
}

function strings(path: string, b: Dict, key: string): string[] {
  const entries = get(b, key, []);
  if (!Array.isArray(entries) || !entries.every((e) => typeof e === "string")) {
    throw new Error(`${path}: ${key} is not a list of strings`);
  }
  return entries;
}

function mergeSource(path: string, settings: Dict, repo: string, home: string, base: boolean, into: SessionPolicy): void {
  const sandbox = has(settings, "sandbox") ? settings["sandbox"] : {};
  if (!isDict(sandbox)) throw new Error(`${path}: sandbox is not an object`);
  const fs = block(sandbox["filesystem"], `${path}: sandbox.filesystem`);
  const net = block(sandbox["network"], `${path}: sandbox.network`);
  const beyond = (d: Dict, known: string[]): boolean => Object.keys(d).some((k) => !known.includes(k));
  if (!base && (beyond(sandbox, ["filesystem", "network"]) || beyond(fs, ["denyRead", "denyWrite"])
    || beyond(net, ["deniedDomains"]))) {
    throw new Error(`${path}: only deny entries of a sandbox block are understood here`);
  }
  into.denyRead.push(...strings(path, fs, "denyRead"));
  into.denyWrite.push(...strings(path, fs, "denyWrite"));
  into.deniedDomains.push(...strings(path, net, "deniedDomains"));
  const perms = block(settings["permissions"], `${path}: permissions`);
  mergeBothReadings(path, get(perms, "deny", []), dirname(path), repo, home, into);
}

function mergeBothReadings(path: string, deny: unknown, settingsDir: string, repo: string, home: string,
  into: SessionPolicy): void {
  mergeDenyRules(path, deny, settingsDir, repo, home, into);
  // Read as relative to the project root as well as to the settings file: the
  // two readings Claude Code has documented for a single leading slash.
  const slashed = (deny as unknown[]).filter((r) => typeof r === "string" && SLASH_RULE_RE.test(pyStrip(r)));
  mergeDenyRules(path, slashed, repo, repo, home, into);
}

function mergeDenyRules(path: string, rules: unknown, settingsDir: string, repo: string, home: string,
  into: SessionPolicy): void {
  if (!Array.isArray(rules)) throw new Error(`${path}: permissions.deny is not a list`);
  for (const rule of rules as unknown[]) {
    if (typeof rule !== "string") throw new Error(`${path}: deny rule ${pyRepr(rule)} is not a string`);
    const match = RULE_RE.exec(pyStrip(rule));
    const tool = match?.[1];
    const content = match?.[2];
    if (tool === "WebFetch" && content?.startsWith("domain:")) {
      into.deniedDomains.push(content.slice("domain:".length));
    } else if (tool === "Read" || tool === "Edit" || tool === "Write") {
      if (!content) throw new Error(`${path}: deny rule ${pyRepr(rule)} names no path`);
      (tool === "Read" ? into.denyRead : into.denyWrite).push(rulePath(content, settingsDir, repo, home));
    }
  }
}

// A deny only narrows, so Claude Code takes one from any scope, the repo's own
// settings files included; nothing else in those files is trusted here.
function mergeProject(path: string, settings: Dict, repo: string, home: string, into: SessionPolicy): void {
  const sandbox = pyOr(settings["sandbox"]);
  const fs = isDict(sandbox) ? pyOr(sandbox["filesystem"]) : null;
  const net = isDict(sandbox) ? pyOr(sandbox["network"]) : null;
  const perms = pyOr(settings["permissions"]);
  if (!isDict(fs) || !isDict(net) || !isDict(perms)) throw new Error(`${path}: sandbox or permissions is not an object`);
  for (const [key, target] of [["denyRead", into.denyRead], ["denyWrite", into.denyWrite]] as const) {
    const entries = get(fs, key, []);
    if (!Array.isArray(entries) || !entries.every((e) => typeof e === "string")) {
      throw new Error(`${path}: sandbox.filesystem.${key} is not a list of paths`);
    }
    target.push(...entries.map((e) => e.startsWith("/") || e.startsWith("~/") ? e : pyJoin(repo, e)));
  }
  into.deniedDomains.push(...strings(path, net, "deniedDomains"));
  mergeBothReadings(path, get(perms, "deny", []), dirname(path), repo, home, into);
}

/** The sandbox the session in PROJECT runs under, from sandbox settings and
 * permission deny rules of every scope as Claude Code composes it, narrowed by
 * the job repo's own project denies. */
function sessionPolicy(repo: string, home: string, project: string, configDir: string, sources: Sources): SessionPolicy {
  const loaded: [string, Dict][] = [];
  for (const [p, required] of sources(home, configDir)) {
    const s = readSettings(p, required);
    if (s !== null) loaded.push([p, s]);
  }
  const [userPath, user] = loaded[0] ?? ["(no settings source)", {}];
  const sandbox = user["sandbox"];
  if (!isDict(sandbox)) throw new Error(`${userPath} has no sandbox block; no job runs without it`);
  const policy: SessionPolicy = { sandbox, denyRead: [], denyWrite: [], deniedDomains: [] };
  loaded.forEach(([p, s], i) => mergeSource(p, s, repo, home, i === 0, policy));
  for (const root of new Set([project, repo])) {
    for (const name of PROJECT_SETTINGS) {
      const s = readSettings(join(root, name), false);
      if (s !== null) mergeProject(join(root, name), s, root, home, policy);
    }
  }
  return policy;
}

export const expandHome = (p: string, home: string): string => p.startsWith("~/") ? pyJoin(home, p.slice(2)) : p;

// Globs go to srt as they are: it expands a read-deny glob and drops a write-deny
// glob on Linux, for a job as for the session.
function srtPolicy(repo: string, home: string, session: SessionPolicy): SrtPolicy {
  const fs = pyOr(session.sandbox["filesystem"]) as Dict;
  const net = pyOr(session.sandbox["network"]) as Dict;
  return {
    network: { ...net, deniedDomains: [...(get(net, "deniedDomains", []) as string[]), ...session.deniedDomains] },
    filesystem: {
      denyRead: session.denyRead,
      allowRead: get(fs, "allowRead", []),
      allowWrite: [repo, ...Object.values(jobCaches(home))],
      denyWrite: [...new Set([...session.denyWrite, ...CLAUDE_CODE_CWD_DENIES.map((p) => join(repo, p))])],
    },
    ripgrep: { command: RIPGREP },
  };
}

export function validateStart(args: unknown, home: string, project: string, configDir: string | null,
  sources: Sources = settingsSources): Job {
  const a = fields(args, ["repo", "argv", "slug", "max_runtime_sec", "profile"]);
  const unit = unitName(get(a, "slug"));
  const argv = get(a, "argv");
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > MAX_ARGV || !argv.every((x) =>
    typeof x === "string" && !x.includes("\0") && [...x].length <= MAX_ARG_CHARS)) {
    throw new Error(`argv must be 1-${MAX_ARGV} strings of at most ${MAX_ARG_CHARS} chars`);
  }
  const runtime = int(a, "max_runtime_sec", DEFAULT_RUNTIME_SEC, MIN_RUNTIME_SEC, MAX_RUNTIME_SEC);
  const profile = get(a, "profile", "repo");
  if (!PROFILES.some((p) => p === profile)) throw new Error(`profile must be one of: ${PROFILES.join(", ")}`);
  const [repo, ident] = canonical(get(a, "repo"), home);
  let dotGit: Stats | null = null;
  try {
    dotGit = lstatSync(join(repo, ".git"));
  } catch (e) {
    if (errno(e) !== "ENOENT") throw e;
  }
  if (!(dotGit?.isDirectory() || dotGit?.isFile())) throw new Error(`${repo} is not the top level of a git work tree`);
  const session = sessionPolicy(repo, home, project, configDir ?? join(home, ".claude"), sources);
  return { unit, repo, ident, readonly: outsideGitDirs(repo, home), argv: argv as string[], runtime,
    profile: profile as Profile, policy: srtPolicy(repo, home, session) };
}

export function properties(job: Job, home: string): string[] {
  const log = logPath(home, job.unit);
  const props = [
    // oneshot: TimeoutStartSec= then bounds the whole run.
    "Type=oneshot", "RemainAfterExit=yes", "SuccessExitStatus=143",
    `TimeoutStartSec=${job.runtime}`,
    `Description=jobs-broker job in ${job.repo}`,
    // srt derives its mandatory denies from its cwd, as for the session's Bash.
    `WorkingDirectory=${job.repo}`, `StandardOutput=append:${log}`,
    // "+": the recorder works on the real home, which the job's
    // ProtectHome=tmpfs would otherwise swallow. Its arguments are fixed here.
    `ExecStopPost=+${PYTHON} ${RECORDER} ${job.unit} ${log}`,
    // ProtectHome=tmpfs already empties /run/user, hiding the user bus. A
    // TemporaryFileSystem= there would make the "+" recorder fail at NAMESPACE.
    ...HARDENING,
    ...HIDDEN.map((p) => `InaccessiblePaths=-${p}`),
    `BindPaths=${job.repo}`, ...Object.values(jobCaches(home)).map((p) => `BindPaths=${p}`),
    ...job.readonly.map(([p]) => `BindReadOnlyPaths=${p}`),
    `BindReadOnlyPaths=${policyPath(home, job.unit)}`,
    `BindReadOnlyPaths=-${home}/.config/git`,
  ];
  if (job.profile === "nix") {
    props.push(`BindReadOnlyPaths=-${home}/.nix-memory-pressure`, "Slice=ram-heavy.slice", "OOMPolicy=kill");
  }
  return props;
}

export function startArgv(job: Job, home: string, srt: string = SRT): string[] {
  const user = userInfo().username;
  const env = [`HOME=${home}`, `USER=${user}`, `LOGNAME=${user}`, "LANG=C.UTF-8",
    `PATH=/etc/profiles/per-user/${user}/bin:${SYSTEM_BIN}`,
    ...Object.entries(jobCaches(home)).map(([v, p]) => `${v}=${p}`)];
  const cmd = ["systemd-run", "--user", "--no-block", `--unit=${job.unit}`, "--expand-environment=no"];
  for (const prop of properties(job, home)) cmd.push("-p", prop);
  return [...cmd, "--", `${SYSTEM_BIN}/env`, "-i", ...env, `${SYSTEM_BIN}/bash`, "-c", WRAPPER,
    "jobs-broker", SRT_TMPDIR,
    ...verifyBindsArgs(`${SYSTEM_BIN}/stat`, [[job.repo, job.ident], ...job.readonly]),
    srt, "-s", policyPath(home, job.unit), "--", ...job.argv];
}

export interface Done {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}
/** Runs argv (looked up on env.PATH) with stdin closed; kills it after timeoutSec. */
export type Exec = (argv: readonly string[], timeoutSec: number, env: Record<string, string>) => Promise<Done>;

export const realExec: Exec = (argv, timeoutSec, env) => new Promise((resolveDone, reject) => {
  const [command = "", ...rest] = argv;
  const child = spawn(command, rest, { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  child.stdout.setEncoding("utf8").on("data", (c: string) => { stdout += c; });
  child.stderr.setEncoding("utf8").on("data", (c: string) => { stderr += c; });
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutSec * 1000);
  const finish = (code: number | null): void => { clearTimeout(timer); resolveDone({ code, stdout, stderr, timedOut }); };
  child.on("error", (e) => { clearTimeout(timer); reject(e); });
  // A killed command's own children may hold its pipes open; do not wait for them.
  child.on("exit", (code) => { if (timedOut) finish(code); });
  child.on("close", (code) => finish(code));
});

export interface Deps {
  home: () => string;
  /** The project whose settings the session loaded. */
  project: () => string;
  /** CLAUDE_CONFIG_DIR, or null for ~/.claude. */
  configDir: () => string | null;
  sources: Sources;
  exec: Exec;
  srt: string;
  /** util-linux flock(1): the start lock is the same flock(2) lock the Python broker took. */
  flock: string;
  startTimeoutSec: number;
  pollMs: number;
}

export function defaultDeps(): Deps {
  return {
    home: () => userInfo().homedir,
    // Claude Code starts a stdio MCP server in the session's project directory and
    // names it in CLAUDE_PROJECT_DIR (measured): the project whose settings it loads.
    project: () => resolve(process.env["CLAUDE_PROJECT_DIR"] || process.cwd()),
    // Claude Code reads the user's settings from CLAUDE_CONFIG_DIR when it is set,
    // and its MCP servers inherit it. Settings given with --settings reach no child.
    configDir: () => {
      const dir = process.env["CLAUDE_CONFIG_DIR"];
      return dir ? resolve(dir) : null;
    },
    sources: settingsSources,
    exec: realExec,
    srt: SRT,
    flock: `${SYSTEM_BIN}/flock`,
    startTimeoutSec: START_TIMEOUT_SEC,
    pollMs: 2000,
  };
}

const env = (home: string): Record<string, string> => ({
  HOME: home, PATH: SYSTEM_BIN, LANG: "C.UTF-8", XDG_RUNTIME_DIR: `/run/user/${process.getuid?.() ?? ""}`,
});

async function systemctl(d: Deps, argv: string[], timeoutSec = 60): Promise<Done> {
  const full = ["systemctl", "--user", ...argv];
  const done = await d.exec(full, timeoutSec, env(d.home()));
  if (done.timedOut) throw new Error(`Command '${pyRepr(full)}' timed out after ${timeoutSec} seconds`);
  return done;
}

type Snap = Record<string, string>;
const field = (snap: Snap, key: string): string => snap[key] ?? "None";

async function show(d: Deps, unit: string): Promise<Snap> {
  const done = await systemctl(d, ["show", `--property=${SHOW.join(",")}`, `${unit}.service`]);
  if (done.code !== 0) {
    throw new Error(`systemctl could not answer about ${unit}.service: ${head(pyStrip(done.stderr), 300)}`);
  }
  const snap: Snap = {};
  for (const line of pySplitlines(done.stdout)) {
    const at = line.indexOf("=");
    if (at >= 0) snap[line.slice(0, at)] = line.slice(at + 1);
  }
  return snap;
}

export function settled(snap: Partial<Snap>): boolean {
  // A unit queued by systemd-run --no-block is inactive/dead with
  // Result=success before ExecStart runs; only an exit timestamp ends it.
  const state = snap["ActiveState"];
  return state === "failed" || (state === "inactive" && Boolean(snap["ExecMainExitTimestamp"]))
    || (state === "active" && snap["SubState"] === "exited");
}

/** Python's Path.mkdir(mode=0o700, parents=True, exist_ok=True): only the leaf gets the mode. */
function mkdirLeaf(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if (errno(e) === "ENOENT" && dirname(dir) !== dir) {
      mkdirSync(dirname(dir), { recursive: true });
      mkdirLeaf(dir);
      return;
    }
    let isDir = false;
    try { isDir = statSync(dir).isDirectory(); } catch { /* reported below */ }
    if (!isDir) throw e;
  }
}

function unlinkIfThere(path: string): void {
  try {
    unlinkSync(path);
  } catch (e) {
    if (errno(e) !== "ENOENT") throw e;
  }
}

/** Takes an exclusive flock(2) on FD's open file description; closing FD releases it. */
function flock(bin: string, fd: number, path: string): Promise<void> {
  return new Promise((done, reject) => {
    const child = spawn(bin, ["-x", "3"], { env: {}, stdio: ["ignore", "ignore", "pipe", fd] });
    let stderr = "";
    child.stderr?.setEncoding("utf8").on("data", (c: string) => { stderr += c; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? done() : reject(new Error(`could not lock ${path}: ${pyStrip(stderr)}`)));
  });
}

const CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

export async function toolStart(args: unknown, d: Deps): Promise<string> {
  const home = d.home();
  const job = validateStart(args, home, d.project(), d.configDir(), d.sources);
  const log = logPath(home, job.unit);
  mkdirLeaf(dirname(log));
  for (const cache of Object.values(jobCaches(home))) mkdirLeaf(cache);
  const lockPath = join(dirname(log), ".start.lock");
  const lock = openSync(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  let done: Done;
  try {
    await flock(d.flock, lock, lockPath);
    if ((await show(d, job.unit))["LoadState"] === "loaded") {
      throw new Error(`${job.unit}.service already exists; stop it first or pick a new slug`);
    }
    unlinkIfThere(log);
    closeSync(openSync(log, CREATE, 0o600));
    const policy = policyPath(home, job.unit);
    unlinkIfThere(policy);
    const fd = openSync(policy, CREATE, 0o600);
    try {
      writeFileSync(fd, JSON.stringify(job.policy));
    } finally {
      closeSync(fd);
    }
    done = await d.exec(startArgv(job, home, d.srt), d.startTimeoutSec, env(home));
  } finally {
    closeSync(lock);
  }
  let late = "";
  if (done.timedOut) {
    const snap = await show(d, job.unit);
    if (snap["LoadState"] !== "loaded") {
      throw new Error(`systemd-run did not answer within ${d.startTimeoutSec}s and ${job.unit}.service was not loaded `
        + "when checked: job not started (check status before reusing the slug)");
    }
    late = `systemd-run timed out after ${d.startTimeoutSec}s, but the unit is ${field(snap, "ActiveState")}/`
      + `${field(snap, "SubState")}\n`;
  } else if (done.code !== 0) {
    throw new Error(`systemd-run could not start ${job.unit}.service: ${head(pyStrip(done.stderr), 500)}`);
  }
  const slug = job.unit.slice(PREFIX.length);
  return `started ${job.unit}.service in ${job.repo} (profile ${job.profile}, stopped after ${job.runtime}s)\n`
    + `${late}log: ${log}\noutcome: status slug=${slug} wait_sec<=${MAX_WAIT_SEC}; host side: wait-for unit ${job.unit} --user`;
}

export async function toolStatus(args: unknown, d: Deps): Promise<string> {
  const a = fields(args, ["slug", "wait_sec"]);
  const unit = unitName(get(a, "slug"));
  const deadline = performance.now() + int(a, "wait_sec", 0, 0, MAX_WAIT_SEC) * 1000;
  let snap: Snap;
  for (;;) {
    snap = await show(d, unit);
    if (snap["LoadState"] !== "loaded") return `no job ${unit}.service is loaded (never started, or stopped)`;
    if (settled(snap) || performance.now() >= deadline) break;
    await sleep(d.pollMs);
  }
  return `unit ${unit}.service ${field(snap, "ActiveState")}/${field(snap, "SubState")} result=${field(snap, "Result")} `
    + `status=${field(snap, "ExecMainStatus")} started=${field(snap, "ExecMainStartTimestamp")} `
    + `exited=${field(snap, "ExecMainExitTimestamp")}\n${settled(snap) ? "settled" : "running"}; log: ${logPath(d.home(), unit)}`;
}

export async function toolLog(args: unknown, d: Deps): Promise<string> {
  const a = fields(args, ["slug", "lines"]);
  const unit = unitName(get(a, "slug"));
  const lines = int(a, "lines", DEFAULT_LOG_LINES, 1, MAX_LOG_LINES);
  const log = logPath(d.home(), unit);
  let fd: number;
  try {
    fd = openSync(log, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    if (errno(e) === "ENOENT") return `no log at ${log}`;
    throw e;
  }
  try {
    let pos = Math.max(0, fstatSync(fd).size - MAX_LOG_BYTES);
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(MAX_LOG_BYTES);
    for (let n; (n = readSync(fd, buf, 0, buf.length, pos)) > 0; pos += n) chunks.push(Buffer.from(buf.subarray(0, n)));
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(Buffer.concat(chunks));
    const tail = pySplitlines(text).slice(-lines);
    return `${log}, last ${tail.length} lines:\n${tail.join("\n")}`;
  } finally {
    closeSync(fd);
  }
}

export async function toolStop(args: unknown, d: Deps): Promise<string> {
  const a = fields(args, ["slug"]);
  const unit = unitName(get(a, "slug"));
  const before = await show(d, unit);
  if (before["LoadState"] !== "loaded") throw new Error(`no job ${unit}.service is loaded`);
  const done = await systemctl(d, ["stop", `${unit}.service`], 120);
  if (done.code !== 0) throw new Error(`could not stop ${unit}.service: ${head(pyStrip(done.stderr), 300)}`);
  await systemctl(d, ["reset-failed", `${unit}.service`]);
  return `stopped and unloaded ${unit}.service (was ${field(before, "ActiveState")}/${field(before, "SubState")} `
    + `result=${field(before, "Result")}); log kept at ${logPath(d.home(), unit)}`;
}

const SLUG = z.string().describe("Job name; the unit is claude-job-<slug>.");

export function createServer(deps: Partial<Deps> = {}): McpServer {
  const d: Deps = { ...defaultDeps(), ...deps };
  const server = new McpServer({ name: "jobs-broker", version: "1.0.0" });
  const reply = (tool: (args: unknown, d: Deps) => Promise<string>) => async (args: unknown) => {
    try {
      return { content: [{ type: "text" as const, text: await tool(args, d) }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text" as const, text: `ERROR: ${message(e)}` }] };
    }
  };
  server.registerTool("start", {
    description: "Starts a long job (nix build, VM test gate, long test suite) as a detached systemd "
      + "user unit that outlives this session. argv runs in repo under the session's own "
      + "sandbox, network allowlist and the write protections a session has in repo "
      + "included, with writes limited to repo; the rest of home and secrets are hidden, and "
      + "it is killed after max_runtime_sec. Caches (nix, cargo, uv, npm, pip) "
      + "are the jobs' own, never the host's. Profile nix uses the ram-heavy slice. "
      + "Read the outcome later with status (wait_sec blocks until it settles) and log.",
    inputSchema: z.strictObject({
      repo: z.string().describe("Top level of a git work tree under ~/Repos or ~/worktrees."),
      argv: z.array(z.string()).describe('Command and arguments, e.g. ["nix", "build", ".#x"].'),
      slug: SLUG,
      max_runtime_sec: z.int().optional().describe(`Default ${DEFAULT_RUNTIME_SEC}, max ${MAX_RUNTIME_SEC}.`),
      profile: z.enum(PROFILES).optional().describe("Default repo."),
    }),
  }, reply(toolStart));
  server.registerTool("status", {
    description: "State, result and exit status of a job this broker started.",
    inputSchema: z.strictObject({
      slug: SLUG,
      wait_sec: z.int().optional().describe(`Block up to this long (max ${MAX_WAIT_SEC}) for it to settle.`),
    }),
  }, reply(toolStatus));
  server.registerTool("log", {
    description: "Tail of a job's combined stdout/stderr, ending MARKER_OK or MARKER_FAILED rc=N.",
    inputSchema: z.strictObject({
      slug: SLUG,
      lines: z.int().optional().describe(`Default ${DEFAULT_LOG_LINES}, max ${MAX_LOG_LINES}.`),
    }),
  }, reply(toolLog));
  server.registerTool("stop", {
    description: "Stops a job this broker started and unloads its unit, freeing the slug.",
    inputSchema: z.strictObject({ slug: SLUG }),
  }, reply(toolStop));
  return server;
}

if (import.meta.main) serveStdio(() => createServer());
