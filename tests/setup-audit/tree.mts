import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Op =
  | { rm: string }
  | { cut: { file: string; text: string } }
  | { unhook: string }
  | { unset: { file: string; path: string[] } };

const SETTINGS = "runtime/settings.json";

// Fixed identity and date: the same ops on the same base always give the same commit sha.
const IDENTITY = {
  GIT_AUTHOR_NAME: "setup-audit",
  GIT_AUTHOR_EMAIL: "setup-audit@invalid",
  GIT_AUTHOR_DATE: "1798000000 +0000",
  GIT_COMMITTER_NAME: "setup-audit",
  GIT_COMMITTER_EMAIL: "setup-audit@invalid",
  GIT_COMMITTER_DATE: "1798000000 +0000",
};

interface Git {
  (args: string[], input?: string): Buffer;
}

function gitWithIndex(repo: string, index: string): Git {
  const env = { ...process.env, ...IDENTITY, GIT_INDEX_FILE: index };
  return (args, input) => {
    try {
      return execFileSync("git", ["-C", repo, ...args], { env, input, maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      const stderr = (err as { stderr?: Buffer }).stderr?.toString().trim();
      throw new Error(`git ${args.join(" ")}: ${stderr || String(err)}`);
    }
  };
}

interface Entry { mode: string; sha: string; path: string }

function entries(git: Git, pathspec: string[] = []): Entry[] {
  return git(["ls-files", "-s", "-z", "--", ...pathspec]).toString("utf8").split("\0").filter(Boolean).map((line) => {
    const [meta = "", path = ""] = line.split("\t");
    const [mode = "", sha = ""] = meta.split(" ");
    return { mode, sha, path };
  });
}

/** A throwaway index. Without WRITE no blob reaches the object store; UNWRITTEN holds those blobs' text for later ops. */
interface Index { git: Git; write: boolean; unwritten: Map<string, string> }

function readFile(ix: Index, file: string): { entry: Entry; text: string } {
  const entry = entries(ix.git).find((e) => e.path === file);
  if (!entry) throw new Error(`${file}: not in the base tree`);
  return { entry, text: ix.unwritten.get(entry.sha) ?? ix.git(["cat-file", "blob", entry.sha]).toString("utf8") };
}

function writeFile(ix: Index, entry: Entry, text: string): void {
  const sha = ix.git(["hash-object", ...(ix.write ? ["-w"] : []), "--stdin"], text).toString().trim();
  if (!ix.write) ix.unwritten.set(sha, text);
  ix.git(["update-index", ...(ix.write ? [] : ["--info-only"]), "--cacheinfo", `${entry.mode},${sha},${entry.path}`]);
}

const dumpJson = (value: unknown): string => JSON.stringify(value, null, 2) + "\n";

export function cutOnce(text: string, cut: string, file: string): string {
  const count = text.split(cut).length - 1;
  if (count !== 1) throw new Error(`cut: text occurs ${count} times in ${file}, expected once: ${JSON.stringify(cut.slice(0, 80))}`);
  return text.replace(cut, () => "");
}

type HookGroup = { hooks?: { command?: unknown }[] };

export function unhook(settingsText: string, needle: string): string {
  const settings = JSON.parse(settingsText) as { hooks?: Record<string, HookGroup[]> };
  const hooks = settings.hooks ?? {};
  let dropped = 0;
  for (const [event, groups] of Object.entries(hooks)) {
    const kept = groups.filter((group) => {
      const before = group.hooks;
      if (!before) return true;
      group.hooks = before.filter((h) => !(typeof h.command === "string" && h.command.includes(needle)));
      dropped += before.length - group.hooks.length;
      return !(before.length > 0 && group.hooks.length === 0);
    });
    if (kept.length === 0 && groups.length > 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (dropped === 0) throw new Error(`unhook: no hook command contains ${JSON.stringify(needle)}`);
  return dumpJson(settings);
}

export function unsetKey(jsonText: string, path: string[], file: string): string {
  const root = JSON.parse(jsonText) as unknown;
  let parent: unknown = root;
  for (const key of path.slice(0, -1)) parent = isObject(parent) ? parent[key] : undefined;
  const last = path.at(-1);
  if (last === undefined || !isObject(parent) || !Object.hasOwn(parent, last)) {
    throw new Error(`unset: ${file} has no key ${path.join(".")}`);
  }
  delete parent[last];
  return dumpJson(root);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function applyOp(ix: Index, op: Op): void {
  if ("rm" in op) {
    const under = entries(ix.git).filter((e) => e.path === op.rm || e.path.startsWith(op.rm.replace(/\/$/, "") + "/"));
    if (under.length === 0) throw new Error(`rm: ${op.rm} is not in the base tree`);
    ix.git(["update-index", "--force-remove", "-z", "--stdin"], under.map((e) => e.path).join("\0") + "\0");
  } else if ("cut" in op) {
    const { entry, text } = readFile(ix, op.cut.file);
    writeFile(ix, entry, cutOnce(text, op.cut.text, op.cut.file));
  } else if ("unhook" in op) {
    const { entry, text } = readFile(ix, SETTINGS);
    writeFile(ix, entry, unhook(text, op.unhook));
  } else {
    const { entry, text } = readFile(ix, op.unset.file);
    writeFile(ix, entry, unsetKey(text, op.unset.path, op.unset.file));
  }
}

function withIndex<T>(repo: string, base: string, ops: Op[], write: boolean, then: (git: Git) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "setup-audit-index-"));
  try {
    const git = gitWithIndex(repo, join(dir, "index"));
    git(["read-tree", base]);
    const ix: Index = { git, write, unwritten: new Map() };
    for (const op of ops) applyOp(ix, op);
    return then(git);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Applies OPS to BASE's tree without a checkout and returns the commit (parent BASE). */
export function buildCommit(repo: string, base: string, ops: Op[], message: string): string {
  return withIndex(repo, base, ops, true, (git) => {
    const tree = git(["write-tree"]).toString().trim();
    return git(["commit-tree", "--no-gpg-sign", "-p", base, "-m", message, tree]).toString().trim();
  });
}

/** Applies OPS to BASE's tree in a throwaway index, writing no objects: throws on the first op that fails. */
export function checkOps(repo: string, base: string, ops: Op[]): void {
  withIndex(repo, base, ops, false, () => undefined);
}
