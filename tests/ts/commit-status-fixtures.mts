// Shared fixtures for the commit-status suites: real Git repositories under a
// temporary root, the one directory the servers here bind into git's
// namespace, and an MCP client wired to the server in memory.
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { createServer, type ServerOptions } from "../../runtime/mcps/commit-status/server.mts";
import { onPath } from "../../runtime/mcps/commit-status/lib/git.mts";
import { statePaths, type StatePaths } from "../../runtime/mcps/commit-status/lib/paths.mts";

export const PKG = new URL("../../runtime/mcps/commit-status/", import.meta.url).pathname;
export const SCHEMA = new URL("../../runtime/skills/advice-refine-test-loop/verdict-schema.json", import.meta.url).pathname;

/** Git for building fixtures: the user's config kept out, a fixed identity. */
export function g(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid",
    "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
    env: { PATH: process.env["PATH"] ?? "", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** The single root the suites' servers bind into git's namespace. */
export const ROOT = mkdtempSync(join(tmpdir(), "commit-status-root-"));

/** A fresh directory inside ROOT. */
export function tmp(prefix: string): string {
  return mkdtempSync(join(ROOT, `${prefix}-`));
}

/** A fresh directory outside ROOT, so outside git's namespace. */
export function outside(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `commit-status-${prefix}-`));
}

const PATH = process.env["PATH"] ?? "";

/** Real bwrap, when it can create the server's namespace here; else null. */
export const REAL_BWRAP = ((): string | null => {
  const found = onPath("bwrap", PATH);
  if (!found) return null;
  const probe = spawnSync(found, ["--die-with-parent", "--new-session", "--unshare-all", "--ro-bind", "/", "/",
    "--tmpfs", homedir(), "--tmpfs", "/tmp", "--tmpfs", "/run", "--dev", "/dev", "--proc", "/proc", "true"]);
  return probe.status === 0 ? found : null;
})();

/** The skip reason of a test that needs real bwrap's namespaces, or false where it has them. */
export const NO_REAL_BWRAP = REAL_BWRAP === null
  ? "SKIPPED: real bwrap cannot create namespaces here (a nested sandbox, or no unprivileged user namespaces)"
  : false;

/** The PATH the suites' servers find bwrap and git on: a no-isolation fake bwrap first where real bwrap cannot run. */
export const GIT_PATH = REAL_BWRAP === null
  ? `${new URL("./commit-status-fake-bin", import.meta.url).pathname}:${PATH}`
  : PATH;

export function write(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

export interface Repo {
  readonly top: string;
  readonly base: string;
  readonly head: string;
}

/**
 * A repository with origin/main at `base` and one feature commit on top.
 * `remote` is origin's URL; `defaultRef` is the remote-tracking ref origin's
 * default branch is recorded under.
 */
export function makeRepo(root: string, opts: { remote?: string; defaultRef?: string } = {}): Repo {
  const top = join(root, "repo");
  mkdirSync(top, { recursive: true });
  g(top, "init", "-q");
  write(join(top, "a.txt"), "one\n");
  g(top, "add", "a.txt");
  g(top, "commit", "-qm", "base");
  const base = g(top, "rev-parse", "HEAD");
  g(top, "remote", "add", "origin", opts.remote ?? "https://github.com/Owner/Repo.git");
  g(top, "update-ref", opts.defaultRef ?? "refs/remotes/origin/main", base);
  write(join(top, "a.txt"), "one\ntwo\n");
  g(top, "commit", "-qam", "feature");
  return { top, base, head: g(top, "rev-parse", "HEAD") };
}

export function commitFile(top: string, file: string, text: string): string {
  write(join(top, file), text);
  g(top, "add", file);
  g(top, "commit", "-qm", `change ${file}`);
  return g(top, "rev-parse", "HEAD");
}

export interface Harness {
  readonly client: Client;
  readonly paths: StatePaths;
  readonly home: string;
}

export async function connect(home: string = outside("home"), options: ServerOptions = {}): Promise<Harness> {
  const paths = statePaths(home);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer({ paths, schemaPath: SCHEMA, roots: [ROOT], path: GIT_PATH, ...options }).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return { client, paths, home };
}

export interface ToolText {
  readonly isError: boolean;
  readonly text: string;
  readonly content: unknown;
}

export async function call(client: Client, name: string, args: Record<string, unknown>): Promise<ToolText> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as { type: string; text?: string }[];
  return { isError: res.isError === true, text: content.map((c) => c.text ?? "").join(""), content };
}

export const PASS = { verdict: "PASS", verdict_reason: "", findings: [] };

export function finding(severity: string): Record<string, unknown> {
  return { severity, autofix_class: "manual", file: "/abs/x.ts", line: 1, rationale: "r", unverifiable: false };
}

export const BLOCKS = { verdict: "BLOCKS", verdict_reason: "x", findings: [finding("HIGH")] };

export const SECRET = "SECRET-TOKEN-4242";

/**
 * A repository whose .git is a `gitdir:` pointer to metadata beside it, with
 * info/grafts a symlink to a file holding SECRET: every git command prints
 * "bad graft data: <its first line>" on stderr. Commits: `one` adds d/x.txt,
 * `two` (HEAD) adds f.txt; origin/main is `one`.
 */
export function graftRepo(root: string): Repo & { meta: string } {
  const top = join(root, "repo");
  const meta = join(root, "meta");
  writeFileSync(join(root, "secret.txt"), `${SECRET}\n`);
  mkdirSync(top, { recursive: true });
  g(top, "init", "-q");
  write(join(top, "d", "x.txt"), "x\n");
  g(top, "add", "d");
  g(top, "commit", "-qm", "one");
  const base = g(top, "rev-parse", "HEAD");
  g(top, "update-ref", "refs/remotes/origin/main", base);
  const head = commitFile(top, "f.txt", "f\n");
  renameSync(join(top, ".git"), meta);
  writeFileSync(join(top, ".git"), `gitdir: ${meta}\n`);
  symlinkSync(join(root, "secret.txt"), join(meta, "info", "grafts"));
  return { top, base, head, meta };
}
