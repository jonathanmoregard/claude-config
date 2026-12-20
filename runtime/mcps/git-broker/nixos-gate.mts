// nixos-config push gate: refuses a broker push of nixos-config `main`.
//
// main auto-deploys as root and its upstream protection does not bind admins.
// The Pre-push checklist this gate once checked is retired here; review and
// smoke evidence move to harness-recorded commit statuses.
//
// It takes the worktree the broker already resolved, never a command string,
// and fails closed: a remote list or branch it cannot read refuses the push.
import { capture } from "./process.mts";
import { sanitizedGitEnv } from "./gitops.mts";
import { decodeLenient, pyHead, pyReprStr, pyStrip, RE, splitlines } from "./py.mts";

// GitHub owner and repository names are case-insensitive.
const NIXOS_REPO_REMOTE_PATTERNS = [/[:/]jonathanmoregard\/nixos-config(?:\.git)?\/?$/i];

export function remoteIsNixosConfig(url: string): boolean {
  const u = pyStrip(url ?? "");
  return u !== "" && NIXOS_REPO_REMOTE_PATTERNS.some((p) => p.test(u));
}

/** Host git without hooks, fsmonitor or lazy fetches. */
async function nixosGit(worktree: string, args: readonly string[], timeoutMs = 10_000): Promise<[number, string, string]> {
  try {
    const done = await capture(
      ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", worktree, ...args],
      { env: { ...sanitizedGitEnv(), GIT_NO_LAZY_FETCH: "1" }, timeoutMs },
    );
    if (done.timedOut) return [-1, "", `Command timed out after ${timeoutMs / 1000} seconds`];
    return [done.rc, decodeLenient(done.stdout), decodeLenient(done.stderr)];
  } catch (exc) {
    return [-1, "", String((exc as Error).message ?? exc)];
  }
}

function cannot(what: string, worktree: string, rc: number, stderr: string): string {
  return `nixos push gate: could not ${what} in ${pyReprStr(worktree)} (git exited ${rc}: `
    + `${pyReprStr(pyHead(pyStrip(stderr), 160))}), so this push is refused rather than passed unchecked.`;
}

export const NIXOS_MAIN_REFUSAL = "nixos push gate: this push would update nixos-config `main` "
  + "directly. main auto-deploys as root and its upstream protection "
  + "does not bind admins. Push a feature branch and open a pull "
  + "request instead.";

/** Refusal text for a push from WORKTREE, or null when it may proceed. */
export async function checkNixosPush(worktree: string): Promise<string | null> {
  const [rrc, remotes, rerr] = await nixosGit(worktree, ["remote", "-v"]);
  if (rrc !== 0) return cannot("list the remotes", worktree, rrc, rerr);
  const isNixos = splitlines(remotes).some((line) => {
    const parts = pyStrip(line).split(new RegExp(`${RE.s}+`, "u"));
    return parts.length >= 2 && remoteIsNixosConfig(parts[1] ?? "");
  });
  if (!isNixos) return null;
  const [brc, branch, berr] = await nixosGit(worktree, ["branch", "--show-current"]);
  if (brc !== 0) return cannot("read the current branch", worktree, brc, berr);
  const name = pyStrip(branch);
  if (name === "") return cannot("name the current branch (HEAD is detached)", worktree, 0, "");
  // The broker pushes the current branch to its own name, so this lands on main.
  if (name === "main") return NIXOS_MAIN_REFUSAL;
  return null;
}
