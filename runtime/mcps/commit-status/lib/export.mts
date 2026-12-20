// Writes a commit's tree to a directory straight from the object store:
// `git ls-tree -r -z` for the entries, `git cat-file --batch` for the bytes.
//
// Not `git archive | tar -x`: archive converts each blob to its worktree
// form, which runs the repository's own smudge filter (measured 2026-12-20,
// git 2.56: a filter.<driver>.smudge in .git/config plus .git/info/attributes
// fires under `git archive`, and --attr-source does not stop it). Raw blobs
// run nothing, and the files are byte-for-byte the commit's blobs.
// Submodule entries (gitlinks) are skipped, as archive skips them.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { git, gitWithInput, type GitScope } from "./git.mts";

interface Entry {
  readonly mode: "100644" | "100755" | "120000";
  readonly oid: string;
  readonly path: string;
}

/** A path inside the export: no empty, `.`, `..` or `.git` component, so nothing lands outside it. */
function safePath(path: string): boolean {
  return path.split("/").every((c) => c !== "" && c !== "." && c !== ".." && c.toLowerCase() !== ".git");
}

async function entries(scope: GitScope, top: string, sha: string): Promise<Entry[]> {
  const res = await git(scope, top, ["ls-tree", "-r", "-z", "--full-tree", sha]);
  if (res.code !== 0) throw new Error(`git ls-tree ${sha} failed with exit code ${res.code}`);
  const out: Entry[] = [];
  const seen = new Set<string>();
  for (const record of res.stdout.toString("utf8").split("\0")) {
    if (record === "") continue;
    // "<mode> SP <type> SP <oid> TAB <path>"
    const tab = record.indexOf("\t");
    const [mode, type, oid] = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    if (type === "commit") continue;
    if (type !== "blob" || (mode !== "100644" && mode !== "100755" && mode !== "120000") || !oid) {
      throw new Error(`unexpected tree entry ${record.slice(0, tab)} for ${path}`);
    }
    if (!safePath(path) || seen.has(path)) throw new Error(`refusing tree entry path ${JSON.stringify(path)}`);
    seen.add(path);
    out.push({ mode, oid, path });
  }
  // A crafted tree can name one path both as a file and as a directory; a
  // symlink there would carry a later write outside the export.
  for (const { path } of out) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join("/"))) throw new Error(`refusing tree entry path ${JSON.stringify(path)}`);
    }
  }
  return out;
}

/** The blobs' bytes, in order, from one `git cat-file --batch` run. */
async function blobs(scope: GitScope, top: string, oids: readonly string[]): Promise<Buffer[]> {
  if (oids.length === 0) return [];
  const res = await gitWithInput(scope, top, ["cat-file", "--batch"], Buffer.from(`${oids.join("\n")}\n`));
  if (res.code !== 0) throw new Error(`git cat-file --batch failed with exit code ${res.code}`);
  const out: Buffer[] = [];
  let at = 0;
  for (const oid of oids) {
    // "<oid> SP blob SP <size> LF <contents> LF"
    const eol = res.stdout.indexOf(0x0a, at);
    const [got, type, size] = res.stdout.subarray(at, eol).toString("utf8").split(" ");
    if (got !== oid || type !== "blob" || size === undefined) throw new Error(`git cat-file --batch: unexpected header for ${oid}`);
    const start = eol + 1;
    const end = start + Number(size);
    out.push(res.stdout.subarray(start, end));
    at = end + 1;
  }
  return out;
}

export async function exportCommit(scope: GitScope, top: string, sha: string, dest: string): Promise<void> {
  const list = await entries(scope, top, sha);
  const data = await blobs(scope, top, list.map((e) => e.oid));
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  const links: [Entry, Buffer][] = [];
  list.forEach((e, i) => {
    const bytes = data[i] ?? Buffer.alloc(0);
    if (e.mode === "120000") {
      links.push([e, bytes]);
      return;
    }
    const path = join(dest, e.path);
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o755 });
    writeFileSync(path, bytes, { mode: e.mode === "100755" ? 0o755 : 0o644, flag: "wx" });
  });
  // Symlinks last, so no file above was written through one.
  for (const [e, target] of links) {
    const path = join(dest, e.path);
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o755 });
    symlinkSync(target.toString("utf8"), path);
  }
}
