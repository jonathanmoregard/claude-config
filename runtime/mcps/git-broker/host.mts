// Effects: repository discovery, dcg, the nixos push gate, broker-created
// targets, and the sandboxed runs.
import { accessSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import * as z from "zod";

import { resolveNearest } from "../lib/paths.mts";
import { run, type RunResult } from "../lib/run.mts";
import {
  boundary, bwrapArgv, checkChecklist, checklist, checkRemoteUrl, githubRepo, hasOverride, type Identity,
  NETWORK_OPERATIONS, NIXOS_HELP, NIXOS_REPO, refuse, repositoryBinds, repositoryEnv, type Sandbox, sandboxEnv, sanitizedEnv, within,
} from "./policy.mts";
import type { GitRequest, Policy } from "./schema.mts";

export const EMPTY_GIT_CONFIG_TEXT = "# Intentionally empty. git-broker bind-mounts this regular file over the\n# repository-local config inside its Codex Git sandbox.\n";

/** Where the broker runs, as the sandbox and children need it. */
export interface Host {
  home: string;
  path: string;
  sshAuthSock: string | undefined;
  runtimeDir: string;
  emptyGitConfig: string;
}

const EXECUTABLES = ["gitExecutable", "bubblewrapExecutable", "validatorExecutable", "credentialHelperExecutable", "githubCliExecutable", "waitForExecutable"] as const;

/** A policy executable as `which` finds it on PATH, symlinks resolved. */
export function executable(policy: Policy, key: (typeof EXECUTABLES)[number], path: string): string {
  const name = policy[key];
  for (const candidate of name.includes("/") ? [name] : path.split(":").filter(Boolean).map((dir) => join(dir, name))) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch {
      // not this one
    }
  }
  return boundary(`required ${key} executable ${JSON.stringify(name)} is unavailable`);
}

// --- discovery ------------------------------------------------------------
// Where the worktree and git directories are comes from the files git itself
// follows (.git, gitdir, commondir), read without running git, so repository
// config plays no part. Every git the broker runs is then pinned to what was
// found here (repositoryEnv), so git can never load a config other than the
// one the sandbox hides. Only origin's URL, which nothing but the config can
// answer, is asked of a host-side git.

function lstatOrUndefined(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/** A regular file's trimmed text; undefined for anything else or on any error. */
function readText(path: string): string | undefined {
  try {
    return lstatSync(path).isFile() ? readFileSync(path, "utf8").trim() : undefined;
  } catch {
    return undefined;
  }
}

/** The linked worktrees a common dir registers: each administrative directory and the worktree its gitdir names. */
function registry(commonDir: string): Array<{ admin: string; worktree: string }> {
  const dir = join(commonDir, "worktrees");
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const admin = join(dir, entry);
    const gitdir = lstatOrUndefined(admin)?.isDirectory() ? readText(join(admin, "gitdir")) : undefined;
    if (gitdir === undefined) return [];
    const dotGit = resolve(admin, gitdir);
    return basename(dotGit) === ".git" ? [{ admin, worktree: resolveNearest(dirname(dotGit)) }] : [];
  });
}

/** Resolves and authenticates a normal or linked worktree named by its exact top level. */
export function identify(repoPath: string, policy: Policy): Identity {
  let real: string;
  try {
    real = realpathSync(repoPath);
  } catch {
    return refuse("repo-path", `repo_path does not resolve to a directory: ${repoPath}`);
  }
  if (real !== repoPath) refuse("repo-path", "repo_path must be canonical and must not traverse symlinks");
  if (!statSync(real).isDirectory() || !within(real, policy.repositoryRoots)) refuse("repo-path", "repo_path is outside approved repository roots");

  const dotGit = join(real, ".git");
  const st = lstatOrUndefined(dotGit);
  if (st === undefined) {
    for (let dir = dirname(real); within(dir, policy.repositoryRoots); dir = dirname(dir)) {
      if (lstatOrUndefined(join(dir, ".git"))) refuse("not-toplevel", "repo_path must name the repository top-level exactly");
    }
    return refuse("not-a-repo", "repo_path is not a Git worktree: it has no .git");
  }
  if (!st.isDirectory() && !st.isFile()) refuse("primary-dot-git", "primary worktree .git must be a real non-symlink directory");
  const checkMetadata = (dir: string): void => {
    if (!within(dir, policy.metadataRoots)) refuse("metadata-outside", "Git metadata resolves outside approved metadata roots");
    if (!existsSync(dir)) refuse("metadata-outside", "Git metadata path does not exist");
  };

  let gitDir = dotGit;
  let commonDir = dotGit;
  if (st.isDirectory() && lstatOrUndefined(join(dotGit, "commondir"))) {
    refuse("primary-dot-git", "primary worktree .git must not name another common dir");
  }
  if (st.isFile()) {
    const pointer = readText(dotGit) ?? refuse("linked-pointer", "linked worktree .git pointer is unreadable");
    if (!pointer.startsWith("gitdir: ")) refuse("linked-pointer", "linked worktree .git pointer is malformed");
    gitDir = resolveNearest(resolve(real, pointer.slice("gitdir: ".length)));
    checkMetadata(gitDir);
    // A gitdir without commondir is a whole repository's (a submodule's), not a linked worktree's.
    const common = readText(join(gitDir, "commondir")) ?? refuse("primary-dot-git", "primary worktree .git must be a real non-symlink directory");
    commonDir = resolveNearest(resolve(gitDir, common));
    if (!registry(commonDir).some((e) => e.admin === gitDir && e.worktree === real)) refuse("linked-unregistered", "linked worktree is absent from common-dir registry");
  }
  checkMetadata(commonDir);
  // What git requires of a git directory; without it git skips this one and keeps looking upward.
  if (!lstatOrUndefined(join(gitDir, "HEAD"))?.isFile() || !["refs", "objects"].every((d) => lstatOrUndefined(join(commonDir, d))?.isDirectory())) {
    refuse("not-a-repo", "repo_path is not a Git worktree: its git dir lacks HEAD, refs/ or objects/");
  }
  if (!lstatOrUndefined(join(commonDir, "config"))?.isFile()) refuse("repo-config", "Git repository config must be a regular non-symlink file");
  return { worktree: real, gitDir, commonDir };
}

const firstError = (r: RunResult, fallback: string): string => (r.stderr.trim() || fallback).slice(0, 300);
const lines = (out: string): string[] => out.split("\n").map((l) => l.trim()).filter(Boolean);

/**
 * The one URL `git remote get-url --all [--push] origin` gives, checked against the policy.
 * The only host-side git: it parses config (remote.*, url.*.insteadOf, includes) and prints,
 * reading no objects (so no lazy fetch), opening no transport, running no hook, fsmonitor
 * or pager (stdout is a pipe).
 */
export async function originUrl(id: Identity, policy: Policy, git: string, host: Host, push = false): Promise<URL & { raw: string }> {
  const r = await run(git, ["-C", id.worktree, "remote", "get-url", ...(push ? ["--push"] : []), "--all", "origin"],
    { env: { ...sanitizedEnv(host.path, false), ...repositoryEnv(id) }, timeoutMs: policy.discoveryTimeoutMs });
  if (r.timedOut) refuse("discovery", "Git repository discovery timed out; refusing execution");
  if (r.exitCode !== 0) refuse("origin", `could not resolve origin remote: ${firstError(r, "git remote get-url failed")}`);
  const urls = lines(r.stdout);
  if (urls.length !== 1) refuse("origin", "origin must resolve to exactly one remote URL");
  return Object.assign(checkRemoteUrl(urls[0]!, policy), { raw: urls[0]! });
}

/** The branch HEAD names, read from HEAD itself. */
function currentBranch(id: Identity, operation: string): string {
  const head = /^ref: refs\/heads\/(.+)$/.exec(readText(join(id.gitDir, "HEAD")) ?? "");
  const branch = head?.[1] ?? refuse("detached", `${operation} requires a non-detached current branch`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) || /\.\.|\/\/|@\{|\/\.\/|(?:[./]|\.lock)$/.test(branch)) refuse("detached", "current branch is not a safe branch name");
  return branch;
}

/** The validated origin URL and current branch a network operation runs with. */
export async function networkContext(r: GitRequest, id: Identity, policy: Policy, git: string, host: Host): Promise<{ remoteUrl?: string; branch?: string }> {
  if (!NETWORK_OPERATIONS.has(r.operation) || r.operation === "clone") return {};
  const remoteUrl = (await originUrl(id, policy, git, host, r.operation === "push" || r.operation === "remote_branch_delete")).raw;
  const branch = r.operation === "push" || r.operation === "pull" ? currentBranch(id, r.operation) : undefined;
  return { remoteUrl, branch };
}

/** One read-only git run in the request's sandbox: offline, repository config hidden. */
export type SandboxRead = (sub: readonly string[]) => Promise<RunResult>;
export const READ_TIMEOUT_MS = 15_000;

export async function branchExists(read: SandboxRead, branch: string): Promise<boolean> {
  const r = await read(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (r.exitCode !== 0 && r.exitCode !== 1) refuse("discovery", `could not determine branch ref state: ${firstError(r, "git show-ref failed")}`);
  return r.exitCode === 0;
}

export function isRegistered(id: Identity, target: string): boolean {
  return registry(id.commonDir).some((e) => e.worktree === target);
}

/** worktree_remove may only remove another linked worktree of this repository. */
export function checkRemovable(id: Identity, target: string, policy: Policy): void {
  if (target === id.worktree) refuse("remove-self", "worktree_remove must run from a different worktree than the one removed");
  if (policy.protectedWorktrees.includes(target)) refuse("remove-protected", "worktree_remove refuses a protected worktree");
  if (!isRegistered(id, target)) refuse("remove-unregistered", "worktree_path is not a linked worktree of this repository");
}

/** A linked worktree's administrative directory, found from the common dir, never from the target. */
export function trustedAdminDir(id: Identity, target: string): string {
  const matches = registry(id.commonDir).filter((e) => e.worktree === target);
  if (matches.length !== 1) refuse("remove-admin", "worktree_remove could not identify exactly one trusted administrative directory");
  const admin = matches[0]!.admin;
  const pointer = readText(join(target, ".git"));
  if (!pointer?.startsWith("gitdir: ")) refuse("remove-pointer", "worktree .git must be a regular non-symlink pointer file");
  let pointed: string;
  try {
    pointed = realpathSync(resolve(target, pointer.slice("gitdir: ".length)));
  } catch {
    return refuse("remove-pointer", "worktree .git pointer does not resolve");
  }
  if (pointed !== realpathSync(admin)) refuse("remove-pointer", "worktree .git pointer disagrees with trusted administrative state");
  return admin;
}

// --- dcg ------------------------------------------------------------------

const DCG_TIMEOUT_MS = 5_000;
const DcgVerdict = z.object({ decision: z.string(), rule_id: z.string().nullish(), reason: z.string().nullish() });
const DcgConfig = z.object({ config_sources: z.array(z.object({ level: z.string(), status: z.string(), path: z.string().nullish() })) });

function parsed<S extends z.ZodType>(schema: S, out: string, what: string): z.output<S> {
  try {
    return schema.parse(JSON.parse(out));
  } catch {
    return boundary(`${what} was not a readable answer: ${JSON.stringify(out.trim().slice(0, 160))}`);
  }
}

/** Refuses unless dcg clears `command` with the user's own policy provably loaded. */
export async function dcgClears(dcg: string, command: string): Promise<void> {
  const verdict = await run(dcg, ["test", "--format", "json", "--stdin"], { input: command, timeoutMs: DCG_TIMEOUT_MS });
  if (verdict.timedOut) boundary(`dcg did not answer within ${DCG_TIMEOUT_MS} ms`);
  const v = parsed(DcgVerdict, verdict.stdout, "dcg's verdict");
  if (v.decision === "deny" && verdict.exitCode === 1) refuse("dcg-deny", `dcg: blocked by rule ${v.rule_id ?? "unknown"}${v.reason ? `: ${v.reason}` : ""}`);
  if (!["allow", "warn"].includes(v.decision) || verdict.exitCode !== 0) boundary(`dcg answered ${v.decision} with exit ${verdict.exitCode}`);

  const config = await run(dcg, ["config", "--format", "json"], { timeoutMs: DCG_TIMEOUT_MS });
  if (config.timedOut || config.exitCode !== 0) boundary(`\`dcg config\` failed: ${config.stderr.trim().slice(0, 160)}`);
  const sources = parsed(DcgConfig, config.stdout, "`dcg config`").config_sources;
  const invalid = sources.find((s) => s.status === "invalid");
  if (invalid) boundary(`dcg's ${invalid.level} config at ${JSON.stringify(invalid.path)} failed to parse`);
  const user = sources.find((s) => s.level === "user");
  if (user?.status !== "loaded") boundary(`dcg's user config is ${user?.status ?? "not reported"}, not loaded`);
}

// --- the nixos-config push gate ------------------------------------------

const ok = (r: RunResult): boolean => r.exitCode === 0;

/**
 * Refuses a push of a nixos-config branch whose HEAD checklist is missing or contradicted.
 * `push` is the URL and branch the push itself uses. A read that fails refuses the push:
 * skipping its check would let the push through unchecked.
 */
export async function nixosGate(push: { remoteUrl?: string; branch?: string }, policy: Policy, read: SandboxRead): Promise<void> {
  if (push.remoteUrl === undefined || push.branch === undefined) throw new Error("push has no validated remote URL and branch");
  // The repository the URL names, as GitHub resolves it: dot segments folded, case and .git ignored.
  const remote = checkRemoteUrl(push.remoteUrl, policy);
  if (remote.hostname.toLowerCase() !== "github.com" || githubRepo(remote) !== NIXOS_REPO) return;
  if (push.branch === "main") {
    // The broker pushes the current branch to its own name, so this lands on
    // main, which deploys as root; main's protection does not bind admins.
    refuse("nixos-main", "nixos push gate: this push would update nixos-config `main` directly. main auto-deploys as root and its " +
      "upstream protection does not bind admins. Push a feature branch and open a pull request instead.");
  }
  const message = await read(["log", "-1", "--format=%B"]);
  if (!ok(message)) refuse("nixos-checklist", "nixos push gate: could not read the HEAD commit message, so its checklist cannot be checked");
  if (hasOverride(message.stdout)) return;
  const fields = checklist(message.stdout) ?? refuse("nixos-checklist", NIXOS_HELP);
  // --text: a -diff attribute in the branch must not turn the content it is checked against into "Binary files differ".
  const diffFrom = (base: string): Promise<RunResult> => read(["diff", "--no-ext-diff", "--no-textconv", "--text", `${base}...HEAD`]);
  let diff = await diffFrom("origin/main");
  if (!ok(diff) || !diff.stdout) {
    const local = await diffFrom("main");
    if (ok(local)) diff = local;
  }
  // An unreadable diff would read as "nothing risky changed", and a pure-data claim would stand unchecked.
  if (!ok(diff)) refuse("nixos-checklist", "nixos push gate: could not read the diff against origin/main or main, so the checklist cannot be checked");
  if (!checkChecklist(fields, diff.stdout)) return;
  const base = await read(["merge-base", "HEAD", "origin/main"]);
  const upstream = await read(["rev-parse", "origin/main"]);
  if (!ok(base) || !ok(upstream)) {
    refuse("nixos-rebase", "nixos push gate: checklist claims 'Rebased on origin/main: yes' but `git merge-base HEAD origin/main` or " +
      "`git rev-parse origin/main` could not be read, so the claim cannot be checked. Fetch origin, rebase, and push again.");
  }
  if (base.stdout.trim() !== upstream.stdout.trim()) {
    refuse("nixos-rebase", `nixos push gate: checklist claims 'Rebased on origin/main: yes' but \`git merge-base HEAD origin/main\` ` +
      `(${base.stdout.trim().slice(0, 12)}) != \`origin/main\` (${upstream.stdout.trim().slice(0, 12)}). Branch is behind main; rebase before pushing.`);
  }
}

// --- targets the broker creates ------------------------------------------

/** A new checkout must not land inside git metadata, a protected worktree, or another checkout. */
function rejectNested(target: string, roots: readonly string[], policy: Policy): void {
  if (target.split("/").includes(".git") || within(target, policy.protectedWorktrees)) {
    refuse("target-nested", "target must not be inside Git metadata or a protected worktree");
  }
  for (let dir = dirname(target); !roots.includes(dir) && within(dir, roots); dir = dirname(dir)) {
    if (lstatOrUndefined(join(dir, ".git"))) refuse("target-nested", `target must not be nested inside the repository at ${dir}`);
  }
}

function createEmpty(target: string, field: string): string {
  if (lstatOrUndefined(target)) refuse("target-exists", `${field} already exists; refusing to overwrite it`);
  let parent: string;
  try {
    parent = realpathSync(dirname(target));
  } catch {
    return refuse("target-parent", `${field} parent must already exist`);
  }
  if (parent !== dirname(target)) refuse("target-parent", `${field} parent must not traverse symlinks`);
  mkdirSync(target, { mode: 0o700 });
  if (realpathSync(target) !== target || lstatSync(target).isSymbolicLink()) {
    rmdirSync(target);
    refuse("target-parent", "created target did not remain canonical");
  }
  return target;
}

export function checkWorktreePath(path: string, policy: Policy): void {
  if (resolveNearest(path) !== path || !within(path, policy.worktreeCreationRoots)) refuse("worktree-path", "worktree_path must be canonical and under an allowed root");
  if (policy.worktreeCreationRoots.includes(path)) refuse("worktree-path", "worktree_path must name a directory below an allowed root");
}

/** The directory the operation creates, made empty and canonical now; undefined when it creates none. */
export function prepareTarget(r: GitRequest, policy: Policy): string | undefined {
  if (r.operation === "worktree_add") {
    rejectNested(r.worktree_path, policy.worktreeCreationRoots, policy);
    return createEmpty(r.worktree_path, "worktree_path");
  }
  if (r.operation !== "clone") return undefined;
  const target = r.repo_path;
  if (!within(target, policy.repositoryRoots) || policy.repositoryRoots.includes(target) || policy.protectedWorktrees.includes(target)) {
    refuse("clone-target", "clone repo_path must be a new directory below an approved repository root");
  }
  rejectNested(target, policy.repositoryRoots, policy);
  return createEmpty(target, "repo_path");
}

/** Removes an emptied directory; a partly populated one stays, because a timeout is not a rollback. */
export function removeIfEmpty(dir: string): boolean {
  try {
    rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

// --- sandboxed git --------------------------------------------------------

/** Opens a directory without following symlinks and proves the descriptor names `path`. */
function openBindDir(path: string): number {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (e) {
    return boundary(`could not open sandbox target ${path}: ${(e as Error).message}`);
  }
  if (readlinkSync(`/proc/self/fd/${fd}`) !== path) {
    closeSync(fd);
    boundary(`sandbox target ${path} resolved elsewhere; refusing`);
  }
  return fd;
}

export interface Step {
  request: GitRequest;
  identity?: Identity;
  remoteUrl?: string;
  /** The broker's own reads: offline, every repository mount read-only. */
  readOnly?: boolean;
  timeoutMs: number;
  signal: AbortSignal;
}

/** Everything a sandbox mounts beyond the repository, each checked to exist as expected. */
function credentialBinds(policy: Policy, host: Host, remoteUrl: string | undefined): { binds: Array<["--ro-bind", string]>; sock?: string } {
  const hooks = lstatOrUndefined(policy.trustedHooksDir);
  if (!hooks?.isDirectory()) boundary(`trusted hooks directory is unavailable: ${policy.trustedHooksDir}`);
  const empty = lstatOrUndefined(host.emptyGitConfig);
  if (!empty?.isFile() || readFileSync(host.emptyGitConfig, "utf8") !== EMPTY_GIT_CONFIG_TEXT) boundary("broker-owned empty Git config is missing or invalid");
  const binds: Array<["--ro-bind", string]> = [["--ro-bind", policy.trustedHooksDir]];
  if (remoteUrl === undefined) return { binds };
  // HTTPS authenticates only through the host credential helper and its
  // token directory; SSH only through the agent socket. No user config is mounted.
  const https = remoteUrl.startsWith("https://");
  const credential = https ? policy.githubHostTokenDir : policy.sshKnownHostsFile;
  if (!existsSync(credential)) boundary(`required credential path is unavailable: ${credential}`);
  binds.push(["--ro-bind", credential]);
  if (https) return { binds };
  if (!host.sshAuthSock?.startsWith("/")) boundary("SSH_AUTH_SOCK is unavailable");
  const sock = resolveNearest(host.sshAuthSock);
  if (!within(sock, [host.runtimeDir])) boundary("SSH_AUTH_SOCK is outside the user runtime dir");
  if (!existsSync(sock)) boundary("SSH_AUTH_SOCK does not exist");
  binds.push(["--ro-bind", sock]);
  return { binds, sock };
}

/** Runs one git argv in the request's bubblewrap sandbox. */
export async function runSandboxed(step: Step, git: readonly string[], policy: Policy, host: Host, bwrap: string): Promise<RunResult> {
  const r = step.request;
  const networked = !step.readOnly && NETWORK_OPERATIONS.has(r.operation);
  const remoteUrl = networked ? (r.operation === "clone" ? r.url : step.remoteUrl) : undefined;
  if (networked && remoteUrl === undefined) throw new Error(`${r.operation} has no validated remote URL`);
  const { binds, sock } = credentialBinds(policy, host, remoteUrl);
  const target = r.operation === "clone" ? r.repo_path : r.operation === "worktree_add" || r.operation === "worktree_remove" ? r.worktree_path : undefined;
  const sandbox: Sandbox = {
    bwrap, home: host.home, runtimeDir: host.runtimeDir, networked, target,
    binds: [...(step.identity ? repositoryBinds(r.operation, step.identity, step.readOnly) : []), ...binds],
    hideConfig: step.identity ? [host.emptyGitConfig, join(step.identity.commonDir, "config")] : undefined,
    chdir: step.identity?.worktree ?? r.repo_path,
  };
  const env = { ...sandboxEnv(r, host.path, host.home), ...(step.identity ? repositoryEnv(step.identity) : {}), ...(sock ? { SSH_AUTH_SOCK: sock } : {}) };
  const fd = target === undefined ? undefined : openBindDir(target);
  try {
    const [file, ...args] = bwrapArgv(sandbox, git);
    const result = await run(file!, args, { env, fds: fd === undefined ? [] : [fd], timeoutMs: step.timeoutMs, signal: step.signal });
    const stopped = result.timedOut || (result.exitCode === undefined && step.signal.aborted);
    return stopped
      ? { ...result, stderr: `${result.stderr}\n[git-broker] stopped before it finished. A timeout or cancellation is not a rollback; inspect the repository before retrying.` }
      : result;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

