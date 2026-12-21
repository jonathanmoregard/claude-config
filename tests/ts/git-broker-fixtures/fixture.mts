// The git-broker fixture: a fake HOME with real repositories, fake bwrap /
// gh / dcg / wait-for / git that record every call, and a policy pointing at
// them. Built once, snapshotted, and restored before each case, so every case
// sees the same absolute paths. Shared by the TypeScript suite and the
// Python-parity harness.
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";

const BIN = join(import.meta.dirname, "bin");
const FAKES = ["record", "bwrap", "git", "gh", "dcg", "wait-for", "gpg"] as const;

export interface Fixture {
  root: string;
  home: string;
  repo: string;
  linked: string;
  wt: string;
  protected: string;
  nixos: string;
  fake: string;
  mode: string;
  watch: string;
  config: string;
  sshSock: string;
}

export type Step =
  | { do: "git"; repo: string; args: string[]; mayFail?: boolean }
  | { do: "write"; path: string; text: string }
  | { do: "mkdir"; path: string }
  | { do: "symlink"; path: string; target: string }
  | { do: "remove"; path: string }
  | { do: "rename"; path: string; to: string }
  | { do: "mode"; name: string; text?: string };

export interface LogEntry {
  prog: string;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  pid?: number;
  command?: string;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "f@example.test",
      GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "f@example.test", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" },
  });
}

function commit(repo: string, files: Record<string, string>, message: string): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), text);
  }
  git(repo, "add", "--all");
  git(repo, "commit", "-q", "--allow-empty", "-m", message);
}

function init(repo: string, origin: string | undefined): void {
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  if (origin) git(repo, "remote", "add", "origin", origin);
}

/** Builds the fixture in a fresh directory; `restore()` returns it to this state. */
export function createFixture(): Fixture & { restore(): void; dispose(): void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "git-broker-fixture-")));
  const home = join(root, "home");
  const uid = userInfo().uid;
  const fx: Fixture = {
    root, home,
    repo: join(home, "Repos/proj"),
    linked: join(home, "worktrees/proj-linked"),
    wt: join(home, "worktrees"),
    protected: join(home, "Repos/protected"),
    nixos: join(home, "Repos/nixos"),
    fake: join(root, "fake"),
    mode: join(root, "mode"),
    watch: join(root, "watch"),
    config: join(root, "config/config.json"),
    sshSock: `/run/user/${uid}/git-broker-fixture-${root.split("-").pop()}.sock`,
  };
  for (const dir of [fx.fake, fx.mode, dirname(fx.config), join(home, ".config/git/hooks"), join(home, ".cache/gh-tokens/host"), join(home, ".ssh"), fx.wt]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(home, ".ssh/known_hosts"), "github.com ssh-ed25519 AAAA\n");
  for (const name of FAKES) {
    cpSync(join(BIN, name), join(fx.fake, name));
    chmodSync(join(fx.fake, name), 0o755);
  }

  init(fx.repo, "https://github.com/Owner/Proj.git");
  commit(fx.repo, { "a.txt": "a\n", "b.txt": "b\n" }, "base");
  git(fx.repo, "branch", "old");
  git(fx.repo, "update-ref", "refs/remotes/origin/main", "main");
  git(fx.repo, "switch", "-q", "-c", "feat/topic");
  commit(fx.repo, { "c.txt": "c\n" }, "topic");
  git(fx.repo, "worktree", "add", "-q", "-b", "feat/linked", fx.linked, "main");

  init(fx.protected, "https://github.com/Owner/Protected.git");
  commit(fx.protected, { "p.txt": "p\n" }, "base");

  init(fx.nixos, "git@github.com:jonathanmoregard/nixos-config.git");
  commit(fx.nixos, { "flake.nix": "{ }\n" }, "base");
  git(fx.nixos, "update-ref", "refs/remotes/origin/main", "main");
  git(fx.nixos, "switch", "-q", "-c", "feat/x");

  const snapshot = join(root, "snapshot");
  cpSync(home, snapshot, { recursive: true, verbatimSymlinks: true });
  const restore = (): void => {
    rmSync(home, { recursive: true, force: true });
    cpSync(snapshot, home, { recursive: true, verbatimSymlinks: true });
    // The copy leaves every index stat-dirty, and git stash create then exits 1 once.
    for (const repo of [fx.repo, fx.linked, fx.protected, fx.nixos]) git(repo, "update-index", "-q", "--refresh");
    for (const name of readdirSync(fx.mode)) rmSync(join(fx.mode, name), { force: true });
    rmSync(join(root, "log.jsonl"), { force: true });
    rmSync(fx.watch, { recursive: true, force: true });
    writeFileSync(fx.sshSock, "");
  };
  restore();
  return { ...fx, restore, dispose: () => { rmSync(root, { recursive: true, force: true }); rmSync(fx.sshSock, { force: true }); } };
}

// Assembled at runtime so the committed files carry no credential-shaped literal for gitleaks to flag.
export const SECRETS = { awsKey: "AKIA" + "ABCDEFGHIJKLMNOP", githubToken: "ghp" + "_" + "a".repeat(36) };

/** Replaces {repo}, {linked}, ... in every string of `value`. */
export function expand<T>(value: T, fx: Fixture): T {
  const vars: Record<string, string> = { ...SECRETS, root: fx.root, home: fx.home, repo: fx.repo, linked: fx.linked, wt: fx.wt, protected: fx.protected, nixos: fx.nixos, fake: fx.fake, sock: fx.sshSock };
  return JSON.parse(JSON.stringify(value), (_k, v: unknown) =>
    typeof v === "string" ? v.replace(/\{(\w+)\}/g, (m, name: string) => vars[name] ?? m) : v) as T;
}

export function applySteps(fx: Fixture, steps: readonly Step[]): void {
  for (const step of expand(steps, fx)) {
    switch (step.do) {
      case "git":
        try {
          git(step.repo, ...step.args);
        } catch (e) {
          if (!step.mayFail) throw e;
        }
        break;
      case "write": mkdirSync(dirname(step.path), { recursive: true }); writeFileSync(step.path, step.text); break;
      case "mkdir": mkdirSync(step.path, { recursive: true }); break;
      case "symlink": symlinkSync(step.target, step.path); break;
      case "remove": rmSync(step.path, { recursive: true, force: true }); break;
      case "rename": renameSync(step.path, step.to); break;
      case "mode": writeFileSync(join(fx.mode, step.name), step.text ?? ""); break;
    }
  }
}

/** The policy the fixture's config.json holds; a null override deletes a key. */
export function policy(fx: Fixture, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    version: 1,
    repositoryRoots: [join(fx.home, "Repos"), fx.wt],
    metadataRoots: [join(fx.home, "Repos"), fx.wt],
    protectedWorktrees: [fx.protected],
    worktreeCreationRoots: [fx.wt],
    allowedRemoteHosts: ["github.com"],
    allowedRemoteSchemes: ["https", "ssh"],
    gitExecutable: join(fx.fake, "git"),
    bubblewrapExecutable: join(fx.fake, "bwrap"),
    validatorExecutable: join(fx.fake, "dcg"),
    credentialHelperExecutable: join(fx.fake, "gh"),
    githubCliExecutable: join(fx.fake, "gh"),
    waitForExecutable: join(fx.fake, "wait-for"),
    watchStatusDir: fx.watch,
    githubHostTokenDir: join(fx.home, ".cache/gh-tokens/host"),
    sshKnownHostsFile: join(fx.home, ".ssh/known_hosts"),
    trustedHooksDir: join(fx.home, ".config/git/hooks"),
    commitUserName: "Fixture Agent",
    commitUserEmail: "agent@example.invalid",
    discoveryTimeoutMs: 5000,
    maxTimeoutMs: 600000,
    outputLimitChars: 60000,
  };
  for (const [key, value] of Object.entries(expand(overrides, fx))) {
    if (value === null) delete base[key];
    else base[key] = value;
  }
  return base;
}

export function writePolicy(fx: Fixture, overrides: Record<string, unknown> = {}, file = fx.config): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ gitBroker: policy(fx, overrides) }));
}

export function readLog(fx: Fixture): LogEntry[] {
  const file = join(fx.root, "log.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogEntry);
}

/** A sandboxed git argv after its leading `-c key=value` pairs: location and subcommand. */
export function gitTail(argv: readonly string[]): string[] {
  let i = 1;
  while (argv[i] === "-c") i += 2;
  return argv.slice(i);
}

/** The git argv each bwrap call ran, in order. */
export function sandboxedGit(log: readonly LogEntry[]): string[][] {
  return log.filter((e) => e.prog === "bwrap").map((e) => gitTail(e.argv.slice(e.argv.indexOf("--") + 1)));
}
