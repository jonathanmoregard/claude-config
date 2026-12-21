// Jobs broker: long jobs as systemd user units, run under srt.
//
// The caller chooses the command. It runs under Anthropic's sandbox runtime
// with the session's own sandbox policy and cwd the repo, so srt derives the
// same mandatory write denies there as for the session's own Bash; writes are
// narrowed to the repo. The unit around it adds durability and hides home and
// system secrets. The only caller inputs either takes are the repo directory,
// the slug, the runtime bound and the profile name.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

import { type Canonical, canonical, isInside, resolveNearest, VERIFY_BINDS, verifyBindsArgs } from "../lib/paths.mts";
import { text } from "../lib/result.mts";
import { run } from "../lib/run.mts";
import { serve } from "../lib/serve.mts";
import { type SrtPolicy, srtPolicy } from "./policy.mts";

const SYSTEM_BIN = "/run/current-system/sw/bin";
const RECORDER = fileURLToPath(new URL("../../scripts/record-user-unit-failure", import.meta.url));
// Both scripts go to the unit inline (bash -c, sh -c): ProtectHome=tmpfs hides
// this file's directory from the unit wherever it lives under home.
const WRAPPER = readFileSync(new URL("./job-wrapper.sh", import.meta.url), "utf8");
const VERIFY = readFileSync(VERIFY_BINDS, "utf8");
const PREFIX = "claude-job-";
const MAX_ARG_CHARS = 4096;
const DEFAULT_RUNTIME_SEC = 4 * 3600;
const MAX_RUNTIME_SEC = 6 * 3600;
const DEFAULT_LOG_LINES = 100;
const MAX_LOG_LINES = 500;
const MAX_LOG_BYTES = 64 * 1024;
const MAX_WAIT_SEC = 540;
// Jobs are a trust tier of their own: they get caches only jobs write and
// nothing more privileged reads, never the host's ~/.cargo (config and
// credentials live there), ~/.cache/uv or ~/.cache/nix (whose gitv3 repos the
// owner's nix runs git in).
const JOB_CACHES = { CARGO_HOME: "cargo", UV_CACHE_DIR: "uv", npm_config_cache: "npm", PIP_CACHE_DIR: "pip", XDG_CACHE_HOME: "xdg" };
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
  "LockPersonality=yes", "RestrictRealtime=yes", "RestrictSUIDSGID=yes", "CapabilityBoundingSet=",
];
const HIDDEN = ["/run/github-app", "/run/dbus", "/run/nscd", "/run/agenix", "/run/agenix.d", "/run/secrets"];

const Slug = z.string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/, "slug must be 1-48 of [A-Za-z0-9_-], starting alphanumeric")
  .describe("Job name; the unit is claude-job-<slug>.");

const StartArgs = z.strictObject({
  repo: z.string().describe("Top level of a git work tree under ~/Repos or ~/worktrees."),
  argv: z.array(z.string().max(MAX_ARG_CHARS).refine((a) => !a.includes("\0"), "argv strings must not hold NUL")).min(1).max(64)
    .describe('Command and arguments, e.g. ["nix", "build", ".#x"].'),
  slug: Slug,
  max_runtime_sec: z.int().min(10).max(MAX_RUNTIME_SEC).default(DEFAULT_RUNTIME_SEC)
    .describe(`Default ${DEFAULT_RUNTIME_SEC}, max ${MAX_RUNTIME_SEC}.`),
  profile: z.enum(["repo", "nix"]).default("repo").describe("Default repo."),
});

/** Where the broker runs and for which session. */
export interface Deps {
  home: string;
  user: string;
  /** Where systemctl, systemd-run and flock are run from. */
  bin: string;
  managedDir: string;
  project: string;
  configDir: string;
  startTimeoutSec: number;
}

// Claude Code starts a stdio MCP server in the session's project directory and
// names it in CLAUDE_PROJECT_DIR (measured); it reads the user's settings from
// CLAUDE_CONFIG_DIR when that is set, and its MCP servers inherit it.
export function defaults(env: Record<string, string | undefined> = process.env): Deps {
  const { homedir: home, username: user } = userInfo();
  return {
    home, user, bin: SYSTEM_BIN, managedDir: "/etc/claude-code",
    project: resolve(env["CLAUDE_PROJECT_DIR"] || "."),
    configDir: env["CLAUDE_CONFIG_DIR"] ? resolve(env["CLAUDE_CONFIG_DIR"]) : join(home, ".claude"),
    startTimeoutSec: 120,
  };
}

interface Job {
  unit: string;
  repo: Canonical;
  /** A worktree's git dirs outside it, bound read-only for git to read. */
  readonly: Canonical[];
  argv: string[];
  runtime: number;
  profile: "repo" | "nix";
  policy: SrtPolicy;
}

const jobFiles = (home: string, unit: string) => {
  const dir = join(home, ".local/state/claude-jobs");
  return { dir, log: join(dir, `${unit}.log`), policy: join(dir, `${unit}.srt.json`) };
};
const jobCaches = (home: string): Array<[string, string]> =>
  Object.entries(JOB_CACHES).map(([v, name]) => [v, join(home, ".cache/claude-jobs", name)]);

// A worktree's git dir outside the repo is hidden with the rest of home, so it
// is bound read-only for git to read; srt never lets it be written.
function outsideGitDirs(repo: string, home: string): Canonical[] {
  const gitfile = join(repo, ".git");
  const st = lstatSync(gitfile);
  if (!st.isFile() || st.size > MAX_ARG_CHARS) return [];
  const pointer = /^gitdir: ([^\n]+)\n?$/.exec(readFileSync(gitfile, "utf8"))?.[1];
  if (pointer === undefined) return [];
  const gitdir = resolveNearest(resolve(repo, pointer));
  let common = gitdir;
  try {
    common = resolveNearest(resolve(gitdir, readFileSync(join(gitdir, "commondir"), "utf8").trim()));
  } catch {
    // no commondir: the git dir is its own common dir
  }
  const found = [...new Set([gitdir, common])].filter((p) => !isInside(repo, p)).map((p) => canonical(p, home, { gitOk: true }));
  return found.filter((p) => !found.some((q) => isInside(q.path, p.path))).sort((a, b) => (a.path < b.path ? -1 : 1));
}

function properties(job: Job, home: string): string[] {
  const { log, policy } = jobFiles(home, job.unit);
  return [
    // oneshot: TimeoutStartSec= then bounds the whole run.
    "Type=oneshot", "RemainAfterExit=yes", "SuccessExitStatus=143", `TimeoutStartSec=${job.runtime}`,
    `Description=jobs-broker job in ${job.repo.path}`,
    // srt derives its mandatory denies from its cwd, as for the session's Bash.
    `WorkingDirectory=${job.repo.path}`, `StandardOutput=append:${log}`,
    // "+": the recorder works on the real home, which the job's
    // ProtectHome=tmpfs would otherwise swallow. Its arguments are fixed here.
    `ExecStopPost=+${SYSTEM_BIN}/python3 ${RECORDER} ${job.unit} ${log}`,
    // ProtectHome=tmpfs already empties /run/user, hiding the user bus. A
    // TemporaryFileSystem= there would make the "+" recorder fail at NAMESPACE.
    ...HARDENING,
    ...HIDDEN.map((p) => `InaccessiblePaths=-${p}`),
    `BindPaths=${job.repo.path}`, ...jobCaches(home).map(([, p]) => `BindPaths=${p}`),
    ...job.readonly.map((p) => `BindReadOnlyPaths=${p.path}`),
    `BindReadOnlyPaths=${policy}`, `BindReadOnlyPaths=-${home}/.config/git`,
    ...(job.profile === "nix" ? [`BindReadOnlyPaths=-${home}/.nix-memory-pressure`, "Slice=ram-heavy.slice", "OOMPolicy=kill"] : []),
  ];
}

function startArgv(job: Job, deps: Deps): string[] {
  const { home, user } = deps;
  const env = [`HOME=${home}`, `USER=${user}`, `LOGNAME=${user}`, "LANG=C.UTF-8", `PATH=/etc/profiles/per-user/${user}/bin:${SYSTEM_BIN}`,
    ...jobCaches(home).map(([v, p]) => `${v}=${p}`)];
  return ["--user", "--no-block", `--unit=${job.unit}`, "--expand-environment=no",
    ...properties(job, home).flatMap((p) => ["-p", p]),
    "--", `${SYSTEM_BIN}/env`, "-i", ...env, `${SYSTEM_BIN}/bash`, "-c", WRAPPER, "jobs-broker", "/tmp/claude",
    `${SYSTEM_BIN}/sh`, "-c", VERIFY, "verify-binds", ...verifyBindsArgs(`${SYSTEM_BIN}/stat`, [job.repo, ...job.readonly]),
    `${SYSTEM_BIN}/srt`, "-s", jobFiles(home, job.unit).policy, "--", ...job.argv];
}

// A unit queued by systemd-run --no-block is inactive/dead with
// Result=success before ExecStart runs; only an exit timestamp ends it.
function settled(snap: Record<string, string>): boolean {
  return snap["ActiveState"] === "failed" || (snap["ActiveState"] === "inactive" && !!snap["ExecMainExitTimestamp"]) ||
    (snap["ActiveState"] === "active" && snap["SubState"] === "exited");
}

function tail(log: string, lines: number): string {
  let fd: number;
  try {
    fd = openSync(log, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return `no log at ${log}`;
    throw e;
  }
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, MAX_LOG_BYTES));
    const all = buf.subarray(0, readSync(fd, buf, 0, buf.length, size - buf.length)).toString("utf8").split(/\r?\n/);
    if (all.at(-1) === "") all.pop();
    const last = all.slice(-lines);
    return `${log}, last ${last.length} lines:\n${last.join("\n")}`;
  } finally {
    closeSync(fd);
  }
}

export function createServer(deps: Deps = defaults()): McpServer {
  const env = { HOME: deps.home, PATH: SYSTEM_BIN, LANG: "C.UTF-8", XDG_RUNTIME_DIR: `/run/user/${process.getuid?.()}` };
  const systemctl = (args: string[], timeoutMs = 60_000) => run(join(deps.bin, "systemctl"), ["--user", ...args], { env, timeoutMs });

  async function show(unit: string): Promise<Record<string, string>> {
    const r = await systemctl(["show", "--property=LoadState,ActiveState,SubState,Result,ExecMainStatus,ExecMainStartTimestamp,ExecMainExitTimestamp",
      `${unit}.service`]);
    if (r.exitCode !== 0) throw new Error(`systemctl could not answer about ${unit}.service: ${r.stderr.trim().slice(0, 300)}`);
    return Object.fromEntries(r.stdout.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  }

  // Every session runs its own broker, so starts are serialized across
  // processes: flock(1) locks the descriptor it inherits, and the lock stays
  // with this process's descriptor until it is closed or the process dies.
  async function lockStarts(dir: string): Promise<number> {
    const fd = openSync(join(dir, ".start.lock"), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      const [code] = await once(spawn(join(deps.bin, "flock"), ["--exclusive", "3"], { stdio: ["ignore", "ignore", "inherit", fd] }), "exit");
      if (code !== 0) throw new Error(`flock could not lock ${dir}/.start.lock (exit ${code})`);
    } catch (e) {
      closeSync(fd);
      throw e;
    }
    return fd;
  }

  function prepare(args: z.output<typeof StartArgs>): Job {
    const repo = canonical(args.repo, deps.home);
    const dotGit = lstatSync(join(repo.path, ".git"), { throwIfNoEntry: false });
    if (!dotGit?.isDirectory() && !dotGit?.isFile()) throw new Error(`${repo.path} is not the top level of a git work tree`);
    const policy = srtPolicy(deps, repo.path, jobCaches(deps.home).map(([, p]) => p));
    return {
      unit: PREFIX + args.slug, repo, readonly: outsideGitDirs(repo.path, deps.home),
      argv: args.argv, runtime: args.max_runtime_sec, profile: args.profile, policy,
    };
  }

  async function start(args: z.output<typeof StartArgs>): Promise<string> {
    const job = prepare(args);
    const files = jobFiles(deps.home, job.unit);
    for (const d of [files.dir, ...jobCaches(deps.home).map(([, p]) => p)]) mkdirSync(d, { recursive: true, mode: 0o700 });
    const timeout = deps.startTimeoutSec;
    const lock = await lockStarts(files.dir);
    let started;
    try {
      if ((await show(job.unit))["LoadState"] === "loaded") throw new Error(`${job.unit}.service already exists; stop it first or pick a new slug`);
      // "wx" is O_EXCL: a fresh file, never one a symlink leads to.
      for (const [path, body] of [[files.log, ""], [files.policy, JSON.stringify(job.policy)]] as const) {
        rmSync(path, { force: true });
        writeFileSync(path, body, { flag: "wx", mode: 0o600 });
      }
      started = await run(join(deps.bin, "systemd-run"), startArgv(job, deps), { env, timeoutMs: timeout * 1000 });
    } finally {
      closeSync(lock);
    }
    let late = "";
    if (started.timedOut) {
      const snap = await show(job.unit);
      if (snap["LoadState"] !== "loaded") {
        throw new Error(`systemd-run did not answer within ${timeout}s and ${job.unit}.service was not loaded when checked: ` +
          "job not started (check status before reusing the slug)");
      }
      late = `systemd-run timed out after ${timeout}s, but the unit is ${snap["ActiveState"]}/${snap["SubState"]}\n`;
    } else if (started.exitCode !== 0) {
      throw new Error(`systemd-run could not start ${job.unit}.service: ${started.stderr.trim().slice(0, 500)}`);
    }
    return `started ${job.unit}.service in ${job.repo.path} (profile ${job.profile}, stopped after ${job.runtime}s)\n${late}log: ${files.log}\n` +
      `outcome: status slug=${args.slug} wait_sec<=${MAX_WAIT_SEC}; host side: wait-for unit ${job.unit} --user`;
  }

  async function status(slug: string, waitSec: number): Promise<string> {
    const unit = PREFIX + slug;
    const deadline = Date.now() + waitSec * 1000;
    let snap = await show(unit);
    while (snap["LoadState"] === "loaded" && !settled(snap) && Date.now() < deadline) {
      await sleep(2000);
      snap = await show(unit);
    }
    if (snap["LoadState"] !== "loaded") return `no job ${unit}.service is loaded (never started, or stopped)`;
    return `unit ${unit}.service ${snap["ActiveState"]}/${snap["SubState"]} result=${snap["Result"]} status=${snap["ExecMainStatus"]} ` +
      `started=${snap["ExecMainStartTimestamp"]} exited=${snap["ExecMainExitTimestamp"]}\n` +
      `${settled(snap) ? "settled" : "running"}; log: ${jobFiles(deps.home, unit).log}`;
  }

  async function stop(slug: string): Promise<string> {
    const unit = PREFIX + slug;
    const before = await show(unit);
    if (before["LoadState"] !== "loaded") throw new Error(`no job ${unit}.service is loaded`);
    const stopped = await systemctl(["stop", `${unit}.service`], 120_000);
    if (stopped.exitCode !== 0) throw new Error(`could not stop ${unit}.service: ${stopped.stderr.trim().slice(0, 300)}`);
    await systemctl(["reset-failed", `${unit}.service`]);
    return `stopped and unloaded ${unit}.service (was ${before["ActiveState"]}/${before["SubState"]} result=${before["Result"]}); ` +
      `log kept at ${jobFiles(deps.home, unit).log}`;
  }

  const server = new McpServer({ name: "jobs-broker", version: "2.0.0" });
  server.registerTool("start", {
    description:
      "Starts a long job (nix build, VM test gate, long test suite) as a detached systemd user unit that outlives this session. " +
      "argv runs in repo under the session's own sandbox, network allowlist and the write protections a session has in repo " +
      "included, with writes limited to repo; the rest of home and secrets are hidden, and it is killed after max_runtime_sec. " +
      "Caches (nix, cargo, uv, npm, pip) are the jobs' own, never the host's. Profile nix uses the ram-heavy slice. " +
      "Read the outcome later with status (wait_sec blocks until it settles) and log.",
    inputSchema: StartArgs,
  }, async (args) => text(await start(args)));
  server.registerTool("status", {
    description: "State, result and exit status of a job this broker started.",
    inputSchema: z.strictObject({
      slug: Slug,
      wait_sec: z.int().min(0).max(MAX_WAIT_SEC).default(0).describe(`Block up to this long (max ${MAX_WAIT_SEC}) for it to settle.`),
    }),
  }, async ({ slug, wait_sec }) => text(await status(slug, wait_sec)));
  server.registerTool("log", {
    description: "Tail of a job's combined stdout/stderr, ending MARKER_OK or MARKER_FAILED rc=N.",
    inputSchema: z.strictObject({
      slug: Slug,
      lines: z.int().min(1).max(MAX_LOG_LINES).default(DEFAULT_LOG_LINES).describe(`Default ${DEFAULT_LOG_LINES}, max ${MAX_LOG_LINES}.`),
    }),
  }, async ({ slug, lines }) => text(tail(jobFiles(deps.home, PREFIX + slug).log, lines)));
  server.registerTool("stop", {
    description: "Stops a job this broker started and unloads its unit, freeing the slug.",
    inputSchema: z.strictObject({ slug: Slug }),
  }, async ({ slug }) => text(await stop(slug)));
  return server;
}

if (import.meta.main) serve(() => createServer());
