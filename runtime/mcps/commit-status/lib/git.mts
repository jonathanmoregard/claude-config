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
import { execFile, spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";

export interface GitResult {
  readonly code: number;
  readonly stdout: Buffer;
}

const DEFAULT_PATH = "/run/current-system/sw/bin:/usr/bin:/bin";
const TIMEOUT_MS = 60_000;
const MAX_BUFFER = 512 * 1024 * 1024;

/** The fixed flags before every subcommand. */
const NEUTRAL_FLAGS = [
  "--no-pager",
  "-c", "core.fsmonitor=false",
  "-c", "diff.external=",
  "-c", "diff.submodule=log",
] as const;

export function gitEnv(): Record<string, string> {
  return {
    PATH: process.env["PATH"] || DEFAULT_PATH,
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

/** Runs `git -C <dir> <neutral flags> <args>`; a non-zero exit is a result, not a throw. */
export function git(dir: string, args: readonly string[]): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", dir, ...NEUTRAL_FLAGS, ...args],
      { env: gitEnv(), encoding: "buffer", timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER },
      (error, stdout) => {
        // execFile's own error message carries the stderr, so it is replaced, not passed on.
        if (error && typeof error.code !== "number") {
          reject(new Error(`git ${args[0] ?? ""} did not finish (${error.signal ?? String(error.code)})`));
          return;
        }
        resolve({ code: error ? Number(error.code) : 0, stdout });
      });
  });
}

/** As git(), with `input` on stdin (for `cat-file --batch`). */
export function gitWithInput(dir: string, args: readonly string[], input: Buffer): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", dir, ...NEUTRAL_FLAGS, ...args],
      { env: gitEnv(), timeout: TIMEOUT_MS, stdio: ["pipe", "pipe", "ignore"] });
    const out: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout: Buffer.concat(out) }));
    child.stdin.end(input);
  });
}

/** Trimmed stdout of a successful run, else null. */
export async function gitText(dir: string, args: readonly string[]): Promise<string | null> {
  const res = await git(dir, args);
  return res.code === 0 ? res.stdout.toString("utf8").trim() : null;
}

/** The commit a revision names, or null. */
export function commitOf(top: string, rev: string): Promise<string | null> {
  return gitText(top, ["rev-parse", "--verify", "-q", `${rev}^{commit}`]);
}

/** `dir` itself when it is the top of a non-bare worktree, else null. */
export async function toplevel(dir: string): Promise<string | null> {
  if (!isAbsolute(dir)) return null;
  let real: string;
  try {
    real = await realpath(dir);
  } catch {
    return null;
  }
  const top = await gitText(real, ["rev-parse", "--show-toplevel"]);
  return top === real ? real : null;
}

/** The origin default branch refs, in the order they are tried. */
export const DEFAULT_BRANCH_REFS = ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"] as const;

/** The first default branch ref that names a commit, or null. */
export async function defaultBranch(top: string): Promise<string | null> {
  for (const ref of DEFAULT_BRANCH_REFS) {
    const sha = await commitOf(top, ref);
    if (sha) return sha;
  }
  return null;
}

/** merge-base(sha, origin default branch), or null when there is none. */
export async function defaultBase(top: string, sha: string): Promise<string | null> {
  const tip = await defaultBranch(top);
  return tip ? gitText(top, ["merge-base", sha, tip]) : null;
}

/** origin's URL exactly as configured (no insteadOf rewriting: the global config is off), or null. */
export function originUrl(top: string): Promise<string | null> {
  return gitText(top, ["config", "--get", "remote.origin.url"]);
}
