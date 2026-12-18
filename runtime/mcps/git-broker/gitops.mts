// Repository discovery, the fixed Git argv for each operation, and the
// bubblewrap boundary it runs in.
import {
  constants, lstatSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync,
} from "node:fs";
import { homedir } from "node:os";

import { BrokerError, EMPTY_GIT_CONFIG, EMPTY_GIT_CONFIG_TEXT, type ExecutableKey, type GitPolicy } from "./policy.mts";
import { capture, type Env } from "./process.mts";
import {
  decodeText, exists, isAbs, isDir, isFile, isParentOf, isSymlink, normpath, parentOf, parents, pathParts, pathWithin, pjoin,
  ParsedUrl, pyErrText, pyExcName, pyHead, pyReprStr, pyStrip, realpath, relativeTo, splitlines, UnicodeDecodeError, which,
} from "./py.mts";
import {
  type GitRequest, type GithubRequest, NETWORK_GIT_OPERATIONS, PROTECTED_WORKTREE_OPERATIONS, READ_ONLY_WORKTREE_OPERATIONS,
  SEQUENCER_ACTIONS, validateBranch,
} from "./requests.mts";
import { SCP_REMOTE, validateRemoteUrl } from "./remote.mts";

export interface GitIdentity {
  worktree: string;
  gitDir: string;
  commonDir: string;
  linked: boolean;
}

export interface Completed { returncode: number; stdout: string; stderr: string }

/** Read-only Git on the host, before any sandbox exists: discovery and ref probes. */
export type Discovery = (argv: readonly string[], policy: GitPolicy) => Promise<Completed>;

const DEFAULT_PATH = "/run/current-system/sw/bin:/usr/bin:/bin";
const GITHUB_OWNER_RE = /^[a-z0-9][a-z0-9-]{0,38}$/;
const GITHUB_NAME_RE = /^[a-z0-9._-]{1,100}$/;
/** O_PATH on Linux; Node does not export it. */
const O_PATH = 0o10000000;

export function sanitizedGitEnv(optionalLocks = false): Env {
  const env: Env = {
    PATH: process.env["PATH"] || DEFAULT_PATH,
    HOME: "/nonexistent",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_LITERAL_PATHSPECS: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/false",
    SSH_ASKPASS: "/bin/false",
  };
  if (!optionalLocks) env["GIT_OPTIONAL_LOCKS"] = "0";
  return env;
}

export function resolveRequiredExecutable(policy: GitPolicy, key: ExecutableKey): string {
  const configured = policy[key];
  const resolved = which(configured);
  if (resolved === null) {
    throw new BrokerError(`BROKEN safety boundary: required ${key} executable ${pyReprStr(configured)} is unavailable`);
  }
  return realpath(resolved);
}

export const runGitDiscovery: Discovery = async (argv, policy) => {
  let done;
  try {
    done = await capture(argv, { env: sanitizedGitEnv(), timeoutMs: policy.discoveryTimeoutMs });
  } catch (exc) {
    throw new BrokerError(`Git repository discovery failed closed: ${pyExcName(exc)}: ${pyErrText(exc)}`);
  }
  if (done.timedOut) throw new BrokerError("Git repository discovery timed out; refusing execution");
  try {
    return { returncode: done.rc, stdout: decodeText(done.stdout), stderr: decodeText(done.stderr) };
  } catch (exc) {
    throw new BrokerError(`Git repository discovery failed closed: UnicodeDecodeError: ${(exc as Error).message}`);
  }
};

const failure = (stderr: string, fallback: string): string => pyHead(pyStrip(stderr || fallback), 300);

function readTextStrict(path: string): string {
  return decodeText(readFileSync(path));
}

/** Resolve and authenticate a normal or linked Git worktree. */
export async function discoverGitIdentity(repoPath: string, policy: GitPolicy, discovery: Discovery): Promise<GitIdentity> {
  if (!isAbs(repoPath)) throw new BrokerError("repo_path must be absolute");
  const lexical = normpath(repoPath);
  let resolved: string;
  try {
    resolved = realpathSync(lexical);
  } catch {
    throw new BrokerError(`repo_path does not resolve to a directory: ${lexical}`);
  }
  if (lexical !== resolved) throw new BrokerError("repo_path must be canonical and must not traverse symlinks");
  if (!isDir(resolved) || !pathWithin(resolved, policy.repositoryRoots)) {
    throw new BrokerError("repo_path is outside approved repository roots");
  }
  const git = resolveRequiredExecutable(policy, "gitExecutable");
  const proc = await discovery([
    git, "-c", "core.hooksPath=/dev/null", "-C", resolved,
    "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir",
  ], policy);
  if (proc.returncode !== 0) {
    throw new BrokerError(`repo_path is not a trustworthy Git worktree: ${failure(proc.stderr, "git rev-parse failed")}`);
  }
  const lines = splitlines(proc.stdout);
  if (lines.length !== 3 || lines.some((line) => !line.startsWith("/"))) {
    throw new BrokerError("Git repository discovery returned malformed paths");
  }
  const [top, gitDir, commonDir] = lines.map((line) => realpath(line)) as [string, string, string];
  if (top !== resolved) throw new BrokerError("repo_path must name the repository top-level exactly");
  if (!pathWithin(gitDir, policy.metadataRoots) || !pathWithin(commonDir, policy.metadataRoots)) {
    throw new BrokerError("Git metadata resolves outside approved metadata roots");
  }
  if (!exists(gitDir) || !exists(commonDir)) throw new BrokerError("Git metadata path does not exist");
  const localConfig = pjoin(commonDir, "config");
  if (!isFile(localConfig) || isSymlink(localConfig)) {
    throw new BrokerError("Git repository config must be a regular non-symlink file");
  }

  const linked = gitDir !== commonDir;
  const dotGit = pjoin(resolved, ".git");
  if (linked) {
    if (!isFile(dotGit)) throw new BrokerError("linked worktree .git pointer is missing or not a file");
    let pointer: string;
    try {
      pointer = pyStrip(readTextStrict(dotGit));
    } catch {
      throw new BrokerError("linked worktree .git pointer is unreadable");
    }
    const prefix = "gitdir: ";
    if (!pointer.startsWith(prefix)) throw new BrokerError("linked worktree .git pointer is malformed");
    const target = pointer.slice(prefix.length);
    const pointed = realpath(isAbs(target) ? target : pjoin(resolved, target));
    if (pointed !== gitDir) throw new BrokerError("linked worktree .git pointer disagrees with Git discovery");
    const listing = await discovery([git, "-c", "core.hooksPath=/dev/null", "-C", resolved, "worktree", "list", "--porcelain"], policy);
    if (listing.returncode !== 0) throw new BrokerError("could not verify linked worktree membership");
    const listed = new Set(worktreeLines(listing.stdout));
    if (!listed.has(resolved)) throw new BrokerError("linked worktree is absent from common-dir registry");
  } else if (isSymlink(dotGit) || !isDir(dotGit) || gitDir !== realpath(dotGit)) {
    throw new BrokerError("primary worktree .git must be a real non-symlink directory");
  }
  return { worktree: resolved, gitDir, commonDir, linked };
}

function worktreeLines(stdout: string): string[] {
  return splitlines(stdout)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => realpath(line.slice("worktree ".length) || "."));
}

export function authorizeGitOperation(identity: GitIdentity, operation: string, policy: GitPolicy): void {
  if (policy.protectedWorktrees.includes(identity.worktree) && !PROTECTED_WORKTREE_OPERATIONS.has(operation)) {
    throw new BrokerError(`Git mutation denied in protected primary worktree: ${identity.worktree}`);
  }
}

/** A validated lowercase owner/name, derived only from origin. */
export async function githubRepoFromOrigin(identity: GitIdentity, policy: GitPolicy, discovery: Discovery): Promise<string> {
  const git = resolveRequiredExecutable(policy, "gitExecutable");
  const proc = await discovery([git, "-c", "core.hooksPath=/dev/null", "-C", identity.worktree, "remote", "get-url", "--all", "origin"], policy);
  if (proc.returncode !== 0) {
    throw new BrokerError(`could not resolve origin remote: ${failure(proc.stderr, "git remote get-url failed")}`);
  }
  const urls = splitlines(proc.stdout).map(pyStrip).filter((line) => line);
  if (urls.length !== 1) throw new BrokerError("origin must resolve to exactly one fetch URL");
  const url = validateRemoteUrl(urls[0], policy);
  let host: string;
  let path: string;
  const scp = SCP_REMOTE.exec(url);
  if (scp !== null) {
    host = (scp[1] ?? "").toLowerCase();
    path = scp[2] ?? "";
  } else {
    const parsed = new ParsedUrl(url);
    host = (parsed.hostname ?? "").toLowerCase();
    path = parsed.path.startsWith("/") ? parsed.path.slice(1) : parsed.path;
  }
  if (host !== "github.com") throw new BrokerError("origin must be hosted on github.com");
  if (path.endsWith(".git")) path = path.slice(0, -4);
  const slash = path.indexOf("/");
  const owner = (slash < 0 ? path : path.slice(0, slash)).toLowerCase();
  const name = (slash < 0 ? "" : path.slice(slash + 1)).toLowerCase();
  if (slash < 0 || name.includes("/") || !GITHUB_OWNER_RE.test(owner) || !GITHUB_NAME_RE.test(name) || name === "." || name === "..") {
    throw new BrokerError("origin has an unsafe GitHub owner/repository path");
  }
  return `${owner}/${name}`;
}

/** Environment for host-side gh and wait-for processes. */
export function githubEnv(): Env {
  return {
    PATH: process.env["PATH"] || DEFAULT_PATH,
    HOME: homedir(),
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    NO_COLOR: "1",
  };
}

/** urllib.parse.quote(value, safe=""). */
function quoteAll(value: string): string {
  return [...new TextEncoder().encode(value)]
    .map((byte) => (/[A-Za-z0-9_.~-]/.test(String.fromCharCode(byte)) && byte < 0x80
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`))
    .join("");
}

/** One fixed gh argv; callers cannot supply flags or endpoints. */
export function buildGithubArgv(request: GithubRequest, repo: string, policy: GitPolicy): string[] {
  const gh = resolveRequiredExecutable(policy, "githubCliExecutable");
  const op = request.operation;
  if (op === "update_branch") return [gh, "pr", "update-branch", String(request.number), "-R", repo];
  if (op === "rerun") {
    return [gh, "run", "rerun", String(request.run_id), ...(request.failed_only ? ["--failed"] : []), "-R", repo];
  }
  if (op !== "repo_settings") throw new BrokerError(`${op} has no gh argv`);
  const [owner, name] = repo.split("/", 2) as [string, string];
  let endpoint: string;
  if (request.kind === "rulesets") {
    endpoint = `repos/${owner}/${name}/rulesets`;
    if (request.ruleset_id !== undefined) endpoint += `/${request.ruleset_id}`;
  } else {
    const branch = quoteAll(request.branch ?? "");
    endpoint = request.kind === "branch_protection"
      ? `repos/${owner}/${name}/branches/${branch}/protection`
      : `repos/${owner}/${name}/rules/branches/${branch}`;
  }
  return [gh, "api", "--method", "GET", endpoint];
}

export function fixedGitConfig(policy: GitPolicy): string[] {
  const helper = resolveRequiredExecutable(policy, "credentialHelperExecutable");
  const values = [
    `core.hooksPath=${policy.trustedHooksDir}`,
    "core.fsmonitor=false",
    "core.pager=cat",
    "pager.status=false",
    "pager.diff=false",
    "commit.gpgSign=false",
    "tag.gpgSign=false",
    "credential.helper=",
    `credential.https://github.com.helper=!${helper} auth git-credential`,
    "protocol.allow=never",
    "protocol.ext.allow=never",
    "protocol.file.allow=never",
    "protocol.https.allow=always",
    "protocol.ssh.allow=always",
    "fetch.recurseSubmodules=false",
    "push.recurseSubmodules=no",
    "submodule.recurse=false",
    "remote.origin.uploadpack=git-upload-pack",
    "remote.origin.receivepack=git-receive-pack",
    "core.sshCommand=/run/current-system/sw/bin/ssh -F /dev/null -oBatchMode=yes "
      + `-oUserKnownHostsFile=${policy.sshKnownHostsFile} -oGlobalKnownHostsFile=/etc/ssh/ssh_known_hosts`,
    "http.proxy=",
    `user.name=${policy.commitUserName}`,
    `user.email=${policy.commitUserEmail}`,
  ];
  return values.flatMap((value) => ["-c", value]);
}

export function stashArgs(request: GitRequest): string[] {
  const action = request.action ?? "push";
  const args = ["stash", action];
  if (action === "push") {
    if (request.include_untracked) args.push("--include-untracked");
    if (request.message) args.push("--message", request.message);
  } else if (action === "show") {
    args.push("--patch", `stash@{${request.index}}`);
  } else if (action !== "list") {
    args.push(`stash@{${request.index}}`);
  }
  return args;
}

/**
 * rebase / merge / cherry-pick / revert start or control actions. Never
 * interactive: no --interactive, --exec or strategy options exist, and the
 * sandbox sets GIT_EDITOR=true so --continue cannot block on an editor.
 */
export function sequencerArgs(request: GitRequest): string[] {
  const op = request.operation;
  const command = op === "cherry_pick" ? "cherry-pick" : op;
  const action = request.action ?? "start";
  if (action !== "start") return [command, `--${action}`];
  if (op === "rebase") return [command, request.onto ?? ""];
  if (op === "merge") {
    const args = [command];
    if (request.ff_mode === "ff_only") args.push("--ff-only");
    else if (request.ff_mode === "no_ff") args.push("--no-ff");
    if (request.message) args.push("--message", request.message);
    else args.push("--no-edit");
    args.push(request.ref ?? "");
    return args;
  }
  if (op === "revert") return [command, "--no-edit", ...(request.commits ?? [])];
  return [command, ...(request.commits ?? [])];
}

export function tagArgs(request: GitRequest): string[] {
  const args = ["tag"];
  if (request.message) args.push("--annotate", "--message", request.message);
  args.push(request.name ?? "");
  if (request.target) args.push(request.target);
  return args;
}

export function restoreArgs(request: GitRequest): string[] {
  const paths = request.paths ?? [];
  if (request.side) return ["checkout", `--${request.side}`, "--", ...paths];
  return ["restore", `--source=${request.source ?? "HEAD"}`, "--staged", "--worktree", "--", ...paths];
}

export function buildGitArgv(
  request: GitRequest, identity: GitIdentity | null, policy: GitPolicy,
  ctx: { remoteUrl?: string | null; currentBranch?: string | null } = {},
): string[] {
  const git = resolveRequiredExecutable(policy, "gitExecutable");
  const argv = [git, ...fixedGitConfig(policy)];
  const op = request.operation;
  if (NETWORK_GIT_OPERATIONS.has(op) && op !== "clone") {
    if (ctx.remoteUrl === undefined || ctx.remoteUrl === null) throw new BrokerError(`${op} requires a validated remote URL`);
    validateRemoteUrl(ctx.remoteUrl, policy);
    argv.push("-c", `remote.origin.url=${ctx.remoteUrl}`, "-c", `remote.origin.pushurl=${ctx.remoteUrl}`);
    // Repository config is hidden, so supply origin's standard fetch refspec.
    argv.push("-c", "remote.origin.fetch=+refs/heads/*:refs/remotes/origin/*");
  }
  if (op === "clone") {
    const url = validateRemoteUrl(request.url, policy);
    argv.push("clone", "--no-recurse-submodules", "--origin", "origin", "--", url, request.repo_path);
    return argv;
  }
  if (identity === null) throw new BrokerError(`${op} requires a discovered Git identity`);
  argv.push("-C", identity.worktree);
  const branch = ctx.currentBranch ?? null;
  if ((op === "pull" || op === "push") && branch === null) throw new BrokerError(`${op} requires a validated current branch`);
  const paths = request.paths ?? [];
  switch (op) {
    case "status": argv.push("status", "--short", "--branch"); break;
    case "diff":
      argv.push("diff");
      if (request.staged) argv.push("--cached");
      if (paths.length > 0) argv.push("--", ...paths);
      break;
    case "log": argv.push("log", "--oneline", "--decorate=no", `--max-count=${request.max_count}`); break;
    case "reflog":
      argv.push("reflog", "show", `--max-count=${request.max_count}`);
      if (request.ref) argv.push(request.ref);
      break;
    case "branch":
      if (request.action === "delete") argv.push("branch", "--delete", request.branch ?? "");
      else argv.push("branch", "--move", request.branch ?? "", request.new_branch ?? "");
      break;
    case "add":
      argv.push("add");
      if (request.all) argv.push("--all");
      else argv.push("--", ...paths);
      break;
    case "unstage": argv.push("restore", "--staged", "--", ...paths); break;
    case "untrack": argv.push("rm", "--cached", "-r", "--quiet", "--", ...paths); break;
    case "restore": argv.push(...restoreArgs(request)); break;
    case "commit":
      argv.push("commit");
      if (request.amend) argv.push("--amend");
      if (request.all) argv.push("--all");
      argv.push("--message", request.message ?? "");
      break;
    case "stash": argv.push(...stashArgs(request)); break;
    case "reset": argv.push("reset", `--${request.mode}`, request.target ?? "", "--"); break;
    case "rebase":
    case "merge":
    case "cherry_pick":
    case "revert":
      argv.push(...sequencerArgs(request));
      break;
    case "tag": argv.push(...tagArgs(request)); break;
    case "pull":
      argv.push("pull", "--ff-only", "--no-rebase", "--no-tags", "--no-recurse-submodules", "origin",
        `refs/heads/${validateBranch(branch, "current branch")}`);
      break;
    case "remote_branch_delete": argv.push("push", "--porcelain", "origin", `:refs/heads/${request.branch}`); break;
    case "worktree_remove": argv.push("worktree", "remove", request.worktree_path ?? ""); break;
    case "fetch": argv.push("fetch", "--prune", "--no-tags", "origin", "+refs/heads/*:refs/remotes/origin/*"); break;
    case "push": {
      const current = validateBranch(branch, "current branch");
      argv.push("push", "--porcelain", "origin", `refs/heads/${current}:refs/heads/${current}`);
      break;
    }
    case "switch":
      argv.push("switch");
      if (request.detach) {
        argv.push("--detach");
        if (request.start_point) argv.push(request.start_point);
      } else if (request.force_create) {
        argv.push("--no-track", "--force-create", request.branch ?? "");
        if (request.start_point) argv.push(request.start_point);
      } else if (request.create) {
        argv.push("--no-track", "--create", request.branch ?? "");
        if (request.start_point) argv.push(request.start_point);
      } else argv.push(request.branch ?? "");
      break;
    case "worktree_add":
      argv.push("worktree", "add");
      if (request.detach) argv.push("--detach", request.worktree_path ?? "");
      else if (request.create) argv.push("--no-track", "-b", request.branch ?? "", request.worktree_path ?? "");
      else argv.push("--no-guess-remote", request.worktree_path ?? "", request.branch ?? "");
      if (request.start_point) argv.push(request.start_point);
      break;
    default: throw new BrokerError(`unsupported Git operation: ${pyReprStr(String(op))}`);
  }
  return argv;
}

/** Open a directory without following symlinks and prove the descriptor names `path`. */
export function openBindDir(path: string): number {
  let fd: number;
  try {
    fd = openSync(path, O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (exc) {
    throw new BrokerError(`could not open sandbox target ${path}: ${pyErrText(exc, path)}`);
  }
  let actual: string;
  try {
    actual = readlinkSync(`/proc/self/fd/${fd}`);
  } catch (exc) {
    closeSync(fd);
    throw new BrokerError(`could not verify sandbox target ${path}: ${pyErrText(exc)}`);
  }
  if (actual !== path) {
    closeSync(fd);
    throw new BrokerError(`sandbox target ${path} resolved to ${actual}; refusing`);
  }
  return fd;
}

function sandboxParentDirs(path: string, hiddenRoots: readonly string[]): string[] {
  for (const root of hiddenRoots) {
    if (path === root || isParentOf(root, path)) {
      const parts = relativeTo(path, root).slice(0, -1);
      const result: string[] = [];
      let current = root;
      for (const part of parts) {
        current = pjoin(current, part);
        result.push(current);
      }
      return result;
    }
  }
  return [];
}

export interface SandboxOptions {
  /** False in argv-shape tests: no existence checks, plain --bind instead of descriptors. */
  existingOnly?: boolean;
  sshAuthSock?: string | null;
  remoteUrl?: string | null;
  /** Receives each target descriptor; the child gets them as fd 3, 4, ... */
  bindFds?: number[];
  emptyGitConfig?: string;
}

/**
 * A bubblewrap command with only the selected Git state writable. Directories
 * the broker creates or removes for the caller (clone and worktree targets)
 * sit in trees the agent can write, so they are bound by an O_NOFOLLOW
 * descriptor verified to name the canonical path: swapping the path for a
 * symlink before bubblewrap starts cannot redirect the writable mount.
 */
export function buildGitSandbox(
  request: GitRequest, identity: GitIdentity | null, policy: GitPolicy, gitArgv: readonly string[], opts: SandboxOptions = {},
): { argv: string[]; env: Env } {
  const existingOnly = opts.existingOnly ?? true;
  const emptyConfig = opts.emptyGitConfig ?? EMPTY_GIT_CONFIG;
  const bwrap = resolveRequiredExecutable(policy, "bubblewrapExecutable");
  const op = request.operation;
  const networked = NETWORK_GIT_OPERATIONS.has(op);
  const home = realpath(homedir());
  const runtimeDir = `/run/user/${process.getuid?.() ?? 0}`;
  const hiddenRoots = [home, "/tmp", runtimeDir];
  const argv = [bwrap, "--die-with-parent", "--new-session", "--unshare-all"];
  if (networked) argv.push("--share-net");
  argv.push("--ro-bind", "/", "/", "--tmpfs", home, "--tmpfs", "/tmp", "--tmpfs", runtimeDir, "--proc", "/proc", "--dev", "/dev");

  const binds: [string, string][] = [];
  const targetBinds: string[] = [];
  if (op === "clone") {
    // The only writable path is the empty, broker-created clone target.
    targetBinds.push(request.repo_path);
  } else {
    if (identity === null) throw new BrokerError(`${op} requires a discovered Git identity`);
    binds.push([READ_ONLY_WORKTREE_OPERATIONS.has(op) ? "--ro-bind" : "--bind", identity.worktree]);
    binds.push(["--bind", identity.commonDir]);
    if (!pathWithin(identity.gitDir, [identity.commonDir])) binds.push(["--bind", identity.gitDir]);
  }
  if (op === "worktree_add" || op === "worktree_remove") targetBinds.push(request.worktree_path ?? "");
  const hooks = policy.trustedHooksDir;
  if (existingOnly && (!isDir(hooks) || isSymlink(hooks))) {
    throw new BrokerError(`BROKEN safety boundary: trusted hooks directory is unavailable: ${hooks}`);
  }
  binds.push(["--ro-bind", hooks]);
  if (existingOnly) {
    let text: string;
    try {
      text = decodeText(readFileSync(emptyConfig));
    } catch {
      throw new BrokerError("BROKEN safety boundary: broker-owned empty Git config is unavailable");
    }
    if (isSymlink(emptyConfig) || text !== EMPTY_GIT_CONFIG_TEXT) {
      throw new BrokerError("BROKEN safety boundary: broker-owned empty Git config is invalid");
    }
  }

  const env = sanitizedGitEnv(true);
  env["HOME"] = home;
  // --continue and merge commits must never wait on an interactive editor.
  env["GIT_EDITOR"] = "true";
  env["GIT_SEQUENCE_EDITOR"] = "true";
  if (op === "stash" || (op === "worktree_remove" && request.force)) {
    // stash takes no caller pathspecs, and --include-untracked relies on
    // git's own ":/" pathspec magic, which literal mode disables.
    delete env["GIT_LITERAL_PATHSPECS"];
  }
  if (networked) {
    const remoteUrl = opts.remoteUrl;
    if (remoteUrl === undefined || remoteUrl === null) throw new BrokerError("network Git operation requires a validated remote URL");
    validateRemoteUrl(remoteUrl, policy);
    const isHttps = remoteUrl.startsWith("https://");
    // HTTPS authenticates only with the host credential-helper wrapper and its
    // token directory; no user config or secret-service bus is mounted.
    for (const path of isHttps ? [policy.githubHostTokenDir] : [policy.sshKnownHostsFile]) {
      if (existingOnly && !exists(path)) {
        throw new BrokerError(`BROKEN safety boundary: required credential path is unavailable: ${path}`);
      }
      binds.push(["--ro-bind", path]);
    }
    if (!isHttps) {
      const socket = opts.sshAuthSock !== undefined && opts.sshAuthSock !== null ? opts.sshAuthSock : process.env["SSH_AUTH_SOCK"];
      if (typeof socket !== "string" || !socket.startsWith("/")) {
        throw new BrokerError("BROKEN safety boundary: SSH_AUTH_SOCK is unavailable");
      }
      const socketPath = realpath(socket);
      if (!pathWithin(socketPath, [runtimeDir])) {
        throw new BrokerError("BROKEN safety boundary: SSH_AUTH_SOCK is outside the user runtime dir");
      }
      if (existingOnly && !exists(socketPath)) throw new BrokerError("BROKEN safety boundary: SSH_AUTH_SOCK does not exist");
      binds.push(["--ro-bind", socketPath]);
      env["SSH_AUTH_SOCK"] = socketPath;
    }
  }

  const seenDirs = new Set<string>();
  for (const path of [...binds.map(([, p]) => p), ...targetBinds]) {
    for (const parent of sandboxParentDirs(path, hiddenRoots)) {
      if (!seenDirs.has(parent)) {
        argv.push("--dir", parent);
        seenDirs.add(parent);
      }
    }
  }
  const seenBinds = new Set<string>();
  for (const [mode, path] of binds) {
    const key = `${mode}\0${path}`;
    if (seenBinds.has(key)) continue;
    argv.push(mode, path, path);
    seenBinds.add(key);
  }
  for (const target of targetBinds) {
    if (!existingOnly) {
      argv.push("--bind", target, target);
      continue;
    }
    if (opts.bindFds === undefined) throw new BrokerError("BROKEN safety boundary: target bind needs a descriptor sink");
    opts.bindFds.push(openBindDir(target));
    argv.push("--bind-fd", String(2 + opts.bindFds.length), target);
  }
  // A repository's local config can name arbitrary filter/diff commands and URL
  // rewrites. Overlay it inside the sandbox after mounting Git metadata, so
  // structured operations cannot become arbitrary execution or silently select
  // a different transport; the command-line config supplies the whole policy.
  if (identity === null) {
    // A fresh clone has no repository-local config yet; git writes it.
    argv.push("--chdir", request.repo_path, "--", ...gitArgv);
    return { argv, env };
  }
  argv.push("--ro-bind", emptyConfig, pjoin(identity.commonDir, "config"));
  argv.push("--chdir", identity.worktree, "--", ...gitArgv);
  return { argv, env };
}

export async function networkGitContext(
  request: GitRequest, identity: GitIdentity, policy: GitPolicy, discovery: Discovery,
): Promise<{ remoteUrl: string | null; currentBranch: string | null }> {
  const op = request.operation;
  if (!NETWORK_GIT_OPERATIONS.has(op) || op === "clone") return { remoteUrl: null, currentBranch: null };
  const git = resolveRequiredExecutable(policy, "gitExecutable");
  const urlArgv = [git, "-c", "core.hooksPath=/dev/null", "-C", identity.worktree, "remote", "get-url"];
  if (op === "push" || op === "remote_branch_delete") urlArgv.push("--push");
  urlArgv.push("--all", "origin");
  const remote = await discovery(urlArgv, policy);
  if (remote.returncode !== 0) {
    throw new BrokerError(`could not resolve origin remote: ${failure(remote.stderr, "git remote get-url failed")}`);
  }
  const urls = splitlines(remote.stdout).map(pyStrip).filter((line) => line);
  if (urls.length !== 1) throw new BrokerError("origin must resolve to exactly one remote URL");
  const remoteUrl = validateRemoteUrl(urls[0], policy);
  let currentBranch: string | null = null;
  if (op === "pull" || op === "push") {
    const current = await discovery([git, "-c", "core.hooksPath=/dev/null", "-C", identity.worktree, "symbolic-ref", "--quiet", "--short", "HEAD"], policy);
    if (current.returncode !== 0) throw new BrokerError(`${op} requires a non-detached current branch`);
    currentBranch = validateBranch(pyStrip(current.stdout), "current branch");
  }
  return { remoteUrl, currentBranch };
}

/** Filesystem steps of target creation; a test substitutes them to reach the unsafe-cleanup path. */
export interface TargetFs {
  mkdir(path: string): void;
  rmdir(path: string): void;
  realpathStrict(path: string): string;
}

const realTargetFs: TargetFs = {
  mkdir: (path) => { mkdirSync(path, { mode: 0o700 }); },
  rmdir: (path) => { rmdirSync(path); },
  realpathStrict: (path) => realpathSync(path),
};

/** A new checkout must not land inside Git metadata or another checkout. */
export function rejectNestedTarget(target: string, roots: readonly string[], policy: GitPolicy): void {
  if (pathParts(target).includes(".git") || pathWithin(target, policy.protectedWorktrees)) {
    throw new BrokerError("target must not be inside Git metadata or a protected worktree");
  }
  for (const ancestor of parents(target)) {
    if (roots.includes(ancestor) || !pathWithin(ancestor, roots)) break;
    const dotGit = pjoin(ancestor, ".git");
    if (exists(dotGit) || isSymlink(dotGit)) throw new BrokerError(`target must not be nested inside the repository at ${ancestor}`);
  }
}

export function createEmptyTarget(target: string, field: string, fs: TargetFs = realTargetFs): string {
  if (exists(target) || isSymlink(target)) throw new BrokerError(`${field} already exists; refusing to overwrite it`);
  let parent: string;
  try {
    parent = fs.realpathStrict(parentOf(target));
  } catch {
    throw new BrokerError(`${field} parent must already exist`);
  }
  if (parent !== parentOf(target)) throw new BrokerError(`${field} parent must not traverse symlinks`);
  try {
    fs.mkdir(target);
  } catch (exc) {
    throw new BrokerError(`could not create worktree target: ${pyErrText(exc, target)}`);
  }
  let canonical = false;
  try { canonical = fs.realpathStrict(target) === target && !isSymlink(target); } catch { canonical = false; }
  if (!canonical) {
    try {
      fs.rmdir(target);
    } catch {
      throw new BrokerError("created noncanonical worktree target and could not remove unsafe worktree target");
    }
    throw new BrokerError("created worktree target did not remain canonical");
  }
  return target;
}

export function prepareWorktreeTarget(request: GitRequest, policy: GitPolicy, fs: TargetFs = realTargetFs): string | null {
  if (request.operation !== "worktree_add") return null;
  const target = request.worktree_path ?? "";
  rejectNestedTarget(target, policy.worktreeCreationRoots, policy);
  return createEmptyTarget(target, "worktree_path", fs);
}

export function prepareCloneTarget(request: GitRequest, policy: GitPolicy): string {
  const target = request.repo_path;
  if (!pathWithin(target, policy.repositoryRoots) || policy.repositoryRoots.includes(target) || policy.protectedWorktrees.includes(target)) {
    throw new BrokerError("clone repo_path must be a new directory below an approved repository root");
  }
  rejectNestedTarget(target, policy.repositoryRoots, policy);
  return createEmptyTarget(target, "repo_path");
}

export async function registeredWorktrees(identity: GitIdentity, policy: GitPolicy, discovery: Discovery): Promise<string[]> {
  const git = resolveRequiredExecutable(policy, "gitExecutable");
  const listing = await discovery([git, "-c", "core.hooksPath=/dev/null", "-C", identity.worktree, "worktree", "list", "--porcelain"], policy);
  if (listing.returncode !== 0) throw new BrokerError("could not list worktrees of this repository");
  return worktreeLines(listing.stdout);
}

/** worktree_remove may only remove another linked worktree of this repository. */
export async function checkRemovableWorktree(identity: GitIdentity, target: string, policy: GitPolicy, discovery: Discovery): Promise<void> {
  if (target === identity.worktree) throw new BrokerError("worktree_remove must run from a different worktree than the one removed");
  if (policy.protectedWorktrees.includes(target)) throw new BrokerError("worktree_remove refuses a protected worktree");
  const entries = await registeredWorktrees(identity, policy, discovery);
  // The first entry is the primary worktree, which git refuses to remove.
  if (!entries.slice(1).includes(target)) throw new BrokerError("worktree_path is not a linked worktree of this repository");
}

/**
 * Remove the emptied mount point git could not rmdir inside the sandbox. The
 * sandbox bind-mounts the target, so git deletes its contents and
 * administrative entry but fails on the final rmdir. Success is judged from
 * state: the target must be an empty real directory the repository no longer
 * lists. A refusal (dirty, locked) leaves files or the registration in place.
 */
export async function finishWorktreeRemove(
  identity: GitIdentity, target: string, policy: GitPolicy, discovery: Discovery, rc: number, stderr: string,
): Promise<[number, string]> {
  if (rc === 0 || !isDir(target) || isSymlink(target)) return [rc, stderr];
  try {
    if (readdirSync(target).length > 0 || (await registeredWorktrees(identity, policy, discovery)).includes(target)) {
      return [rc, stderr];
    }
    rmdirSync(target);
  } catch {
    return [rc, stderr];
  }
  return [0, "[git-broker] worktree removed"];
}

/** Test one validated local ref without interpreting repository config. */
export async function branchExists(identity: GitIdentity, branch: string, policy: GitPolicy, discovery: Discovery): Promise<boolean> {
  const name = validateBranch(branch);
  const git = resolveRequiredExecutable(policy, "gitExecutable");
  const proc = await discovery([git, "-c", "core.hooksPath=/dev/null", "-C", identity.worktree, "show-ref", "--verify", "--quiet", `refs/heads/${name}`], policy);
  if (proc.returncode !== 0 && proc.returncode !== 1) {
    throw new BrokerError(`could not determine branch ref state: ${failure(proc.stderr, "git show-ref failed")}`);
  }
  return proc.returncode === 0;
}

/** The refs before a rename, so the refs after it can prove it happened. */
export async function checkBranchRename(identity: GitIdentity, request: GitRequest, policy: GitPolicy, discovery: Discovery): Promise<string | null> {
  const branch = request.branch ?? "";
  const next = request.new_branch ?? "";
  if (!(await branchExists(identity, branch, policy, discovery))) return `branch ${pyReprStr(branch)} does not exist`;
  if (await branchExists(identity, next, policy, discovery)) return `branch ${pyReprStr(next)} already exists`;
  return null;
}

/** Git moves the ref, then exits non-zero because the sandbox's config is read-only; the moved ref is the success. */
export async function finishBranchRename(
  identity: GitIdentity, request: GitRequest, policy: GitPolicy, discovery: Discovery, rc: number, stderr: string,
): Promise<[number, string]> {
  if (rc === 0 || (await branchExists(identity, request.branch ?? "", policy, discovery))
    || !(await branchExists(identity, request.new_branch ?? "", policy, discovery))) {
    return [rc, stderr];
  }
  return [0, pyStrip(`${stderr}\n[git-broker] branch renamed`)];
}

/**
 * Fixed local Git argv for a broker-owned prerequisite step. With `gitDir`
 * the repository is named explicitly and never discovered from `worktree`, so
 * a `.git` planted in the worktree is not read.
 */
export function auxiliaryGitArgv(worktree: string, policy: GitPolicy, subcommand: readonly string[], gitDir?: string): string[] {
  const git = resolveRequiredExecutable(policy, "gitExecutable");
  const location = gitDir === undefined ? ["-C", worktree] : [`--git-dir=${gitDir}`, `--work-tree=${worktree}`];
  return [git, ...fixedGitConfig(policy), ...location, ...subcommand];
}

/** A linked worktree's administrative directory, resolved from the common directory's own registry. */
export function trustedWorktreeAdminDir(identity: GitIdentity, target: string): string {
  const registry = pjoin(identity.commonDir, "worktrees");
  const expected = pjoin(target, ".git");
  let candidates: string[];
  try {
    candidates = readdirSync(registry).map((name) => pjoin(registry, name));
  } catch {
    throw new BrokerError("could not read linked-worktree administrative state");
  }
  const matches: string[] = [];
  for (const candidate of candidates) {
    try {
      const gitdirFile = pjoin(candidate, "gitdir");
      if (!lstatSync(candidate).isDirectory() || !lstatSync(gitdirFile).isFile()) continue;
      if (pyStrip(readTextStrict(gitdirFile)) === expected) matches.push(candidate);
    } catch {
      continue;
    }
  }
  if (matches.length !== 1) {
    throw new BrokerError("worktree_remove could not identify exactly one trusted administrative directory");
  }
  const adminDir = matches[0] ?? "";
  const pointerFile = pjoin(target, ".git");
  let pointer: string;
  let regular: boolean;
  try {
    regular = lstatSync(pointerFile).isFile();
    pointer = pyStrip(readTextStrict(pointerFile));
  } catch (exc) {
    if (exc instanceof UnicodeDecodeError || typeof (exc as { code?: unknown }).code === "string") {
      throw new BrokerError("worktree .git pointer is missing or unreadable");
    }
    throw exc;
  }
  if (!regular || !pointer.startsWith("gitdir: ")) throw new BrokerError("worktree .git must be a regular non-symlink pointer file");
  const raw = pointer.slice("gitdir: ".length);
  let pointed: string;
  let trusted: string;
  try {
    pointed = realpathSync(isAbs(raw) ? raw : pjoin(target, raw));
    trusted = realpathSync(adminDir);
  } catch {
    throw new BrokerError("worktree .git pointer does not resolve");
  }
  if (pointed !== trusted) throw new BrokerError("worktree .git pointer disagrees with trusted administrative state");
  return adminDir;
}

