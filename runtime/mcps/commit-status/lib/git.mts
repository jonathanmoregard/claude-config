// Git with the user's and the system's configuration neutralised, and with
// every repository-configured program the commands below could reach turned
// off on the command line (command-line -c beats the repo's .git/config).
//
// The repository's own .git/config is NOT neutralised by GIT_CONFIG_GLOBAL or
// GIT_CONFIG_NOSYSTEM. A worktree command (status, a diff against the
// worktree, add) can run a program it names (core.fsmonitor, a clean filter)
// outside the sandbox. So callers here run commit-to-commit plumbing only.
//
// Git's stderr is never kept. A repository the agent crafted can make git
// print a file the sandbox hides (an info/grafts symlink: "bad graft data:
// <its first line>"), so no git text but parsed stdout may reach a result.
//
// Git runs in a bwrap namespace that sees, of $HOME, /tmp and /run, only the
// scope's roots (read-only). This server runs outside the Bash sandbox, with
// the user's full read authority, over metadata the sandboxed agent writes: a
// `.git` gitdir pointer, an include.path, a symlinked ref or object store, an
// alternates entry or a submodule's pointer could otherwise name any file the
// sandbox hides. In the namespace such a path names nothing, and git fails.
// bwrap missing or failing to start is a refusal; git never runs bare.
import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

export interface GitResult {
  readonly code: number;
  readonly stdout: Buffer;
}

/** Where git may look: `roots` are the only parts of $HOME, /tmp and /run its namespace shows. */
export interface GitScope {
  readonly roots: readonly string[];
  /** The PATH bwrap and git are found on. */
  readonly path: string;
}

/** The repository roots: what the agent works in, and $HOME itself is not writable to it. */
export function defaultRoots(home: string = homedir()): string[] {
  return [join(home, "Repos"), join(home, "worktrees")];
}

export function defaultScope(): GitScope {
  return { roots: defaultRoots(), path: process.env["PATH"] || DEFAULT_PATH };
}

/** A refusal with a fixed message: git cannot be confined, so it does not run. */
export class GitSandboxUnavailable extends Error {}

export const SANDBOX_MISSING = "git's sandbox is unavailable: bwrap was not found on PATH";
export const SANDBOX_FAILED = "git's sandbox is unavailable: bwrap could not start";
export const GIT_MISSING = "git was not found on PATH";

const DEFAULT_PATH = "/run/current-system/sw/bin:/usr/bin:/bin";
const TIMEOUT_MS = 60_000;
const MAX_BUFFER = 512 * 1024 * 1024;
/** The child's fd bwrap reports on (--json-status-fd): "child-pid" after the clone, "exit-code" once the command has run. */
const STATUS_FD = 3;

/** The fixed flags before every subcommand. */
const NEUTRAL_FLAGS = [
  "--no-pager",
  "-c", "core.fsmonitor=false",
  "-c", "diff.external=",
  "-c", "diff.submodule=log",
] as const;

export function gitEnv(path: string): Record<string, string> {
  return {
    PATH: path,
    HOME: "/nonexistent",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
}

/** The first executable file `name` on `path` (absolute entries only), or null. */
export function onPath(name: string, path: string): string | null {
  for (const dir of path.split(":")) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here; try the next entry.
    }
  }
  return null;
}

/** The roots that exist, canonical. */
function realRoots(roots: readonly string[]): string[] {
  const out: string[] = [];
  for (const root of roots) {
    try {
      out.push(realpathSync(root));
    } catch {
      // A root that does not exist binds nothing.
    }
  }
  return out;
}

function within(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    const rel = relative(root, path);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}

/**
 * bwrap's argv for `git -C <dir> <neutral flags> <args>`: everything
 * read-only, $HOME, /tmp and /run empty, then only the roots bound back.
 * `gitPath` is git's real path, resolved outside: /run/current-system is gone inside.
 */
export function sandboxArgv(
  bwrap: string, gitPath: string, home: string, roots: readonly string[], dir: string, args: readonly string[],
): string[] {
  return [
    bwrap, "--die-with-parent", "--new-session", "--unshare-all", "--json-status-fd", String(STATUS_FD),
    "--ro-bind", "/", "/", "--tmpfs", home, "--tmpfs", "/tmp", "--tmpfs", "/run", "--dev", "/dev", "--proc", "/proc",
    ...roots.flatMap((root) => ["--ro-bind", root, root]),
    "--", gitPath, "-C", dir, ...NEUTRAL_FLAGS, ...args,
  ];
}

/**
 * True when bwrap's status lines report the sandboxed command as run to its
 * exit. Measured on bwrap 0.12: "child-pid" comes right after the clone, so a
 * mount or exec failure still reports it; only a command that ran gets an
 * "exit-code" line.
 */
function ran(status: string): boolean {
  return status.split("\n").some((line) => {
    try {
      const parsed: unknown = JSON.parse(line);
      return typeof parsed === "object" && parsed !== null && typeof (parsed as Record<string, unknown>)["exit-code"] === "number";
    } catch {
      return false;
    }
  });
}

/** Runs git in its namespace; a non-zero exit is a result, not a throw. */
function run(scope: GitScope, dir: string, args: readonly string[], input: Buffer | null): Promise<GitResult> {
  const bwrap = onPath("bwrap", scope.path);
  if (!bwrap) return Promise.reject(new GitSandboxUnavailable(SANDBOX_MISSING));
  const found = onPath("git", scope.path);
  if (!found) return Promise.reject(new GitSandboxUnavailable(GIT_MISSING));
  const [, ...argv] = sandboxArgv(bwrap, realpathSync(found), realpathSync(homedir()), realRoots(scope.roots), dir, args);
  return new Promise((resolve, reject) => {
    const child = spawn(bwrap, argv, {
      env: gitEnv(scope.path), timeout: TIMEOUT_MS, stdio: [input ? "pipe" : "ignore", "pipe", "ignore", "pipe"],
    });
    const out: Buffer[] = [];
    let size = 0;
    let status = "";
    child.stdout?.on("data", (b: Buffer) => {
      size += b.length;
      if (size > MAX_BUFFER) child.kill("SIGKILL");
      else out.push(b);
    });
    child.stdio[STATUS_FD]?.on("data", (b: Buffer) => {
      status += b.toString("utf8");
    });
    child.on("error", () => reject(new GitSandboxUnavailable(SANDBOX_FAILED)));
    child.on("close", (code, signal) => {
      // Neither the signal's cause nor anything git printed is passed on.
      if (code === null || size > MAX_BUFFER) reject(new Error(`git ${args[0] ?? ""} did not finish (${signal ?? "output too large"})`));
      else if (!ran(status)) reject(new GitSandboxUnavailable(SANDBOX_FAILED));
      else resolve({ code, stdout: Buffer.concat(out) });
    });
    if (input) {
      // A bwrap or git that exits before reading it all is reported by "close"; the broken pipe adds nothing.
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    }
  });
}

/** Runs `git -C <dir> <neutral flags> <args>` in its namespace; a non-zero exit is a result, not a throw. */
export function git(scope: GitScope, dir: string, args: readonly string[]): Promise<GitResult> {
  return run(scope, dir, args, null);
}

/** As git(), with `input` on stdin (for `cat-file --batch`). */
export function gitWithInput(scope: GitScope, dir: string, args: readonly string[], input: Buffer): Promise<GitResult> {
  return run(scope, dir, args, input);
}

/** Trimmed stdout of a successful run, else null. */
export async function gitText(scope: GitScope, dir: string, args: readonly string[]): Promise<string | null> {
  const res = await git(scope, dir, args);
  return res.code === 0 ? res.stdout.toString("utf8").trim() : null;
}

/** The commit a revision names, or null. */
export function commitOf(scope: GitScope, top: string, rev: string): Promise<string | null> {
  return gitText(scope, top, ["rev-parse", "--verify", "-q", `${rev}^{commit}`]);
}

/** `dir` itself when it is the top of a non-bare worktree inside the scope's roots, else null. */
export async function toplevel(scope: GitScope, dir: string): Promise<string | null> {
  if (!isAbsolute(dir)) return null;
  let real: string;
  try {
    real = await realpath(dir);
  } catch {
    return null;
  }
  if (!within(real, realRoots(scope.roots))) return null;
  const top = await gitText(scope, real, ["rev-parse", "--show-toplevel"]);
  return top === real ? real : null;
}

/** The origin default branch refs, in the order they are tried. */
export const DEFAULT_BRANCH_REFS = ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"] as const;

/** The first default branch ref that names a commit, or null. */
export async function defaultBranch(scope: GitScope, top: string): Promise<string | null> {
  for (const ref of DEFAULT_BRANCH_REFS) {
    const sha = await commitOf(scope, top, ref);
    if (sha) return sha;
  }
  return null;
}

/** merge-base(sha, origin default branch), or null when there is none. */
export async function defaultBase(scope: GitScope, top: string, sha: string): Promise<string | null> {
  const tip = await defaultBranch(scope, top);
  return tip ? gitText(scope, top, ["merge-base", sha, tip]) : null;
}

/** origin's URL exactly as configured (no insteadOf rewriting: the global config is off), or null. */
export function originUrl(scope: GitScope, top: string): Promise<string | null> {
  return gitText(scope, top, ["config", "--get", "remote.origin.url"]);
}
