// The one path canonicaliser the broker puts every input path through, ported
// from runtime/mcps/broker_paths.py (which agent-e2e-broker still uses).
import { lstatSync, readlinkSync } from "node:fs";
import { join } from "node:path";

export const ROOTS = ["Repos", "worktrees"] as const;
export const MAX_PATH_CHARS = 4096;
// systemd splits and unquotes path-list properties (BindPaths=, ...) and
// expands % specifiers, so a path is used only when nothing in it is special.
const PLAIN_PATH_RE = /^\/[A-Za-z0-9._@+/-]*$/;

/** pathlib's spelling of an absolute path: no empty or "." components, ".." kept. */
export function purePath(p: string): string {
  return "/" + p.split("/").filter((c) => c !== "" && c !== ".").join("/");
}

/** pathlib's `Path(base) / rel`: an absolute rel replaces base. */
export function pyJoin(base: string, rel: string): string {
  return purePath(rel.startsWith("/") ? rel : `${base}/${rel}`);
}

const parentOf = (p: string): string => p === "/" ? "/" : p.slice(0, p.lastIndexOf("/")) || "/";
const nameOf = (p: string): string => p.slice(p.lastIndexOf("/") + 1);

/** `a` is a strict ancestor of `b` (pathlib's `a in b.parents`). */
export function isParent(a: string, b: string): boolean {
  return a !== b && (a === "/" || b.startsWith(`${a}/`));
}

/**
 * Python's non-strict os.path.realpath: symlinks resolved component by
 * component, so ".." after a link leaves the link's target, and a missing
 * component ends resolution with the rest appended as written.
 */
export function realpath(p: string): string {
  const seen = new Map<string, string | null>();
  const walk = (start: string, rest: string): [string, boolean] => {
    let path = rest.startsWith("/") ? "/" : start;
    const names = rest.split("/");
    for (const [i, name] of names.entries()) {
      if (name === "" || name === ".") continue;
      if (name === "..") { path = parentOf(path); continue; }
      const next = join(path, name);
      let link = false;
      try { link = lstatSync(next).isSymbolicLink(); } catch { /* missing: kept as written */ }
      if (!link) { path = next; continue; }
      if (seen.has(next)) {
        const known = seen.get(next);
        if (known !== null && known !== undefined) { path = known; continue; }
        return [join(next, ...names.slice(i + 1)), false];
      }
      seen.set(next, null);
      const [resolved, ok] = walk(path, readlinkSync(next));
      if (!ok) return [resolved, false];
      seen.set(next, resolved);
      path = resolved;
    }
    return [path, true];
  };
  return purePath(walk("/", p)[0]);
}

export function roots(home: string): string[] {
  return ROOTS.map((r) => realpath(join(home, r)));
}

// git takes a directory for a git dir only if it holds HEAD itself (setup.c,
// is_git_directory); objects and refs may live elsewhere through commondir, and
// HEAD may be a symlink. So whatever holds a HEAD entry counts.
export function isGitDir(path: string): boolean {
  try {
    lstatSync(join(path, "HEAD"));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw e;
  }
  return true;
}

/** Python's repr() of a JSON value, for messages that quote caller input. */
export function pyRepr(v: unknown): string {
  if (typeof v === "string") {
    const q = v.includes("'") && !v.includes('"') ? '"' : "'";
    let out = "";
    for (const ch of v) {
      const c = ch.codePointAt(0) ?? 0;
      out += ch === "\\" ? "\\\\" : ch === q ? `\\${q}` : ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t"
        : c < 0x20 || c === 0x7f ? `\\x${c.toString(16).padStart(2, "0")}` : ch;
    }
    return q + out + q;
  }
  if (v === null || v === undefined) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(", ")}]`;
  if (typeof v === "object") return `{${Object.entries(v).map(([k, x]) => `${pyRepr(k)}: ${pyRepr(x)}`).join(", ")}}`;
  return String(v);
}

/**
 * [real path, "dev:ino"] of RAW, a KIND under ~/Repos or ~/worktrees.
 *
 * The last component is not followed: a symlink there is refused, so the
 * inode returned is the one a later bind mount must still find. Unless
 * GIT_OK, a path in or at a git directory is refused, bare ones included.
 */
export function canonical(raw: unknown, home: string, kind: "dir" | "file" = "dir", gitOk = false): [string, string] {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.includes("\0") || [...raw].length > MAX_PATH_CHARS
    || raw.split("/").includes("..")) {
    throw new Error(`${pyRepr(raw)} must be an absolute path without '..'`);
  }
  const path = purePath(raw);
  const real = path === "/" ? realpath("/") : pyJoin(realpath(parentOf(path)), nameOf(path));
  let st;
  try {
    st = lstatSync(real, { bigint: true });
  } catch {
    throw new Error(`${path} does not exist`);
  }
  if (!PLAIN_PATH_RE.test(real)) throw new Error(`${pyRepr(real)} has characters other than [A-Za-z0-9._@+/-]`);
  if (kind === "dir" ? !st.isDirectory() : !st.isFile()) {
    throw new Error(`${path} is not a ${kind === "dir" ? "directory" : "file"} (a symlink is refused)`);
  }
  const root = roots(home).find((r) => isParent(r, real));
  if (root === undefined) throw new Error(`${path} is not inside ~/Repos or ~/worktrees`);
  if (!gitOk) {
    const lineage = [real];
    for (let p = real; p !== "/"; ) lineage.push(p = parentOf(p));
    if (path.split("/").includes(".git") || real.split("/").includes(".git")
      || lineage.some((p) => isParent(root, p) && isGitDir(p))) {
      throw new Error(`${path} is inside a git directory`);
    }
  }
  return [real, `${st.dev}:${st.ino}`];
}

// The manager resolves Bind*Paths= only when a unit starts, so a directory
// swapped for a symlink after canonical() checked it would be bound instead.
// A unit's first process therefore proves each bound path is the inode that was
// checked, from inside its own mount namespace, before anything else runs.
// Arguments: STAT PATH DEV:INO ... -- REST, STAT an absolute path so the
// unit's PATH cannot pick it; the caller defines `refuse`.
export const VERIFY_BINDS = String.raw`
stat_bin=$1; shift
while [ "$1" != -- ]; do
  if [ "$("$stat_bin" -c %d:%i -- "$1")" != "$2" ]; then
    echo "$1 is not the directory that was checked; not run"
    refuse
  fi
  shift 2
done
shift
`;

export function verifyBindsArgs(statBin: string, pairs: readonly (readonly [string, string])[]): string[] {
  if (!statBin.startsWith("/")) throw new Error(`stat must be an absolute path: ${pyRepr(statBin)}`);
  return [statBin, ...pairs.flatMap(([p, ident]) => [p, ident]), "--"];
}
