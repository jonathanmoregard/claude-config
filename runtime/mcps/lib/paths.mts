import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const BROKER_ROOTS = ["Repos", "worktrees"] as const;
const MAX_PATH_CHARS = 4096;
// systemd splits and unquotes path-list properties (BindPaths=, ...) and
// expands % specifiers, so a path is used only when nothing in it is special.
const PLAIN_PATH = /^\/[A-Za-z0-9._@+/-]*$/;

/** The script a unit runs first to prove its bound paths are the checked inodes. */
export const VERIFY_BINDS = fileURLToPath(new URL("./verify-binds.sh", import.meta.url));

/** True when `path` lies strictly below `root`; both absolute and already resolved. */
export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** realpath of the nearest existing ancestor, with the rest of `path` appended. */
export function resolveNearest(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(resolveNearest(parent), basename(path));
  }
}

export function brokerRoots(home: string): string[] {
  return BROKER_ROOTS.map((r) => resolveNearest(join(home, r)));
}

/** git takes a directory for a git dir when it holds a HEAD entry, whatever HEAD is. */
function isGitDir(path: string): boolean {
  try {
    lstatSync(join(path, "HEAD"));
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw e;
  }
}

export interface Canonical {
  path: string;
  /** "dev:ino", as `stat -c %d:%i` prints it. */
  ident: string;
}

/**
 * The one path check every bind-mounting broker applies: RAW must be a `kind`
 * under ~/Repos or ~/worktrees. Its last component is not followed, so the
 * inode returned is the one a later bind mount must still find. Unless
 * `gitOk`, a path in or at a git directory is refused, bare ones included.
 */
export function canonical(raw: unknown, home: string, opts: { kind?: "dir" | "file"; gitOk?: boolean } = {}): Canonical {
  const { kind = "dir", gitOk = false } = opts;
  if (typeof raw !== "string" || !isAbsolute(raw) || raw.includes("\0") || raw.length > MAX_PATH_CHARS || raw.split("/").includes("..")) {
    throw new Error(`${JSON.stringify(raw)} must be an absolute path without '..'`);
  }
  let real: string;
  let st;
  try {
    real = join(realpathSync(dirname(raw)), basename(raw));
    st = lstatSync(real, { bigint: true });
  } catch {
    throw new Error(`${raw} does not exist`);
  }
  if (!PLAIN_PATH.test(real)) throw new Error(`${JSON.stringify(real)} has characters other than [A-Za-z0-9._@+/-]`);
  if (kind === "dir" ? !st.isDirectory() : !st.isFile()) {
    throw new Error(`${raw} is not a ${kind === "dir" ? "directory" : "file"} (a symlink is refused)`);
  }
  const root = brokerRoots(home).find((r) => isInside(r, real));
  if (root === undefined) throw new Error(`${raw} is not inside ~/Repos or ~/worktrees`);
  if (!gitOk) {
    const below: string[] = [];
    for (let p = real; isInside(root, p); p = dirname(p)) below.push(p);
    if ([raw, real].some((p) => p.split("/").includes(".git")) || below.some(isGitDir)) {
      throw new Error(`${raw} is inside a git directory`);
    }
  }
  return { path: real, ident: `${st.dev}:${st.ino}` };
}

/** verify-binds.sh's arguments before the command: STAT PATH DEV:INO ... -- */
export function verifyBindsArgs(stat: string, paths: readonly Canonical[]): string[] {
  if (!isAbsolute(stat)) throw new Error(`stat must be an absolute path: ${JSON.stringify(stat)}`);
  return [stat, ...paths.flatMap((p) => [p.path, p.ident]), "--"];
}
