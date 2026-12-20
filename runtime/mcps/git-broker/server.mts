// Git broker: structured `git` and `github` tools, never shell text or raw
// argv. Git runs inside a broker-built bubblewrap sandbox that hides HOME
// and the repository's own config; GitHub operations are a closed set of
// host-side gh and wait-for commands. Every request passes the policy in
// config.json (read fresh per call) and dcg before anything runs.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

import { type CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { quote } from "shell-quote";

import { loadConfig } from "../lib/config.mts";
import { commandResult } from "../lib/output.mts";
import { failure, text } from "../lib/result.mts";
import { run, type RunResult } from "../lib/run.mts";
import { serve } from "../lib/serve.mts";
import {
  branchExists, checkRemovable, checkWorktreePath, dcgClears, executable, GATE_READ_TIMEOUT_MS, type Host, identify, isRegistered, networkContext, nixosGate,
  originUrl, prepareTarget, removeIfEmpty, runSandboxed, type Step, trustedAdminDir,
} from "./host.mts";
import {
  auxiliaryArgv, authorize, checkRemoteUrl, dcgCommand, dcgExempt, type GitContext, gitArgv, githubArgv, githubEnv, githubRepo, type Identity,
  Refusal, refuse,
} from "./policy.mts";
import {
  DEFAULT_TIMEOUT_MS, GIT_DESCRIPTION, GITHUB_DESCRIPTION, GitInput, type GitOf, type GitRequest, GithubInput, type GithubRequest, type Policy, PolicyFile,
} from "./schema.mts";
import { ensureStatusDir, statusPath, Watches } from "./watch.mts";

const HERE = new URL(".", import.meta.url);

export interface Deps {
  configPath: string;
  home: string;
  path: string;
  sshAuthSock?: string;
  emptyGitConfig?: string;
}

function defaults(): Deps {
  return { configPath: fileURLToPath(new URL("config.json", HERE)), home: homedir(), path: process.env.PATH ?? "", sshAuthSock: process.env.SSH_AUTH_SOCK };
}

const ok = (r: RunResult): boolean => r.exitCode === 0;
const withNote = (r: RunResult, note: string): RunResult => ({ ...r, stderr: `${r.stderr.trimEnd()}\n${note}`.trim() });

class Broker {
  readonly host: Host;
  readonly configPath: string;
  readonly watches = new Watches();

  constructor(deps: Deps) {
    this.configPath = deps.configPath;
    this.host = {
      home: deps.home, path: deps.path, sshAuthSock: deps.sshAuthSock, runtimeDir: `/run/user/${process.getuid?.()}`,
      emptyGitConfig: deps.emptyGitConfig ?? fileURLToPath(new URL("empty-git-config", HERE)),
    };
  }

  policy(timeout: number | undefined): { policy: Policy; timeoutMs: number } {
    let policy: Policy;
    try {
      policy = loadConfig(PolicyFile, this.configPath).gitBroker;
    } catch (e) {
      return refuse("config", `git-broker policy config is missing, unreadable, or malformed; refusing execution: ${(e as Error).message}`);
    }
    if (timeout !== undefined && timeout > policy.maxTimeoutMs) refuse("timeout", `timeout must be an integer from 1 to ${policy.maxTimeoutMs}`);
    return { policy, timeoutMs: timeout ?? Math.min(DEFAULT_TIMEOUT_MS, policy.maxTimeoutMs) };
  }

  output(r: RunResult, policy: Policy): CallToolResult {
    return commandResult(r, { limit: policy.outputLimitChars, tag: "[git-broker]" });
  }

  async git(r: GitRequest, signal: AbortSignal): Promise<CallToolResult> {
    const { policy, timeoutMs } = this.policy(r.timeout);
    if (r.operation === "worktree_add" || r.operation === "worktree_remove") checkWorktreePath(r.worktree_path, policy);
    if (r.operation === "clone") checkRemoteUrl(r.url, policy);
    if (!dcgExempt(r)) await dcgClears(executable(policy, "validatorExecutable", this.host.path), dcgCommand(r));
    const git = executable(policy, "gitExecutable", this.host.path);

    let identity: Identity | undefined;
    let network: { remoteUrl?: string; branch?: string } = {};
    if (r.operation !== "clone") {
      identity = identify(r.repo_path, policy);
      authorize(identity.worktree, r.operation, policy);
      if (r.operation === "worktree_remove") checkRemovable(identity, r.worktree_path, policy);
      network = await networkContext(r, identity, policy, git, this.host);
      if (r.operation === "branch" && r.action === "rename") {
        if (!(await branchExists(identity, r.branch, policy, git, this.host))) refuse("branch-missing", `branch ${JSON.stringify(r.branch)} does not exist`);
        if (await branchExists(identity, r.new_branch!, policy, git, this.host)) refuse("branch-exists", `branch ${JSON.stringify(r.new_branch)} already exists`);
      }
    }

    const ctx: GitContext = { git, credentialHelper: executable(policy, "credentialHelperExecutable", this.host.path), identity, ...network };
    const bwrap = executable(policy, "bubblewrapExecutable", this.host.path);
    const step: Step = { request: r, identity, remoteUrl: network.remoteUrl, timeoutMs, signal };
    const sandboxed = (argv: readonly string[]): Promise<RunResult> => runSandboxed(step, argv, policy, this.host, bwrap);
    const aux = (worktree: string, sub: readonly string[], gitDir?: string): Promise<RunResult> => sandboxed(auxiliaryArgv(policy, ctx, worktree, sub, gitDir));
    if (r.operation === "push") {
      const reads: Step = { ...step, readOnly: true, timeoutMs: GATE_READ_TIMEOUT_MS };
      await nixosGate(network, (sub) => runSandboxed(reads, auxiliaryArgv(policy, ctx, identity!.worktree, sub), policy, this.host, bwrap));
    }

    const target = prepareTarget(r, policy);
    let completed = false;
    try {
      let result: RunResult;
      if (r.operation === "restore") result = await restore(r, identity!, aux, () => sandboxed(gitArgv(r, policy, ctx)));
      else if (r.operation === "worktree_remove") {
        result = await removeWorktree(r, identity!, aux, () => sandboxed(gitArgv(r, policy, ctx)));
        if (!ok(result) && !isRegistered(identity!, r.worktree_path) && removeIfEmpty(r.worktree_path)) {
          // The target is a bind mount inside the sandbox, so git empties and
          // unregisters it but cannot rmdir it. Success is judged from state.
          const notes = result.stderr.split("\n").filter((l) => l.startsWith("[git-broker] "));
          result = { ...result, exitCode: 0, timedOut: false, stderr: ["[git-broker] worktree removed", ...notes].join("\n") };
        }
      } else {
        result = await sandboxed(gitArgv(r, policy, ctx));
        if (r.operation === "branch" && r.action === "rename" && !ok(result) &&
          !(await branchExists(identity!, r.branch, policy, git, this.host)) && (await branchExists(identity!, r.new_branch!, policy, git, this.host))) {
          // git moves the ref, then fails writing the sandbox's read-only config; the moved ref is the success.
          result = withNote({ ...result, exitCode: 0 }, "[git-broker] branch renamed");
        }
      }
      completed = ok(result);
      return this.output(result, policy);
    } finally {
      if (target !== undefined && !completed) removeIfEmpty(target);
    }
  }

  async github(r: GithubRequest, signal: AbortSignal): Promise<CallToolResult> {
    const { policy, timeoutMs } = this.policy(r.timeout);
    const git = executable(policy, "gitExecutable", this.host.path);
    const identity = identify(r.repo_path, policy);
    const repo = githubRepo(await originUrl(identity, policy, git, this.host));
    const gh = executable(policy, "githubCliExecutable", this.host.path);
    const env = githubEnv(this.host.path, this.host.home);
    const dcg = (): string => executable(policy, "validatorExecutable", this.host.path);
    const host = (argv: readonly string[]): Promise<RunResult> => run(argv[0]!, argv.slice(1), { env, cwd: "/", timeoutMs, signal });
    if (r.operation !== "watch") {
      const argv = githubArgv(gh, r, repo);
      await dcgClears(dcg(), quote(argv));
      return this.output(await host(argv), policy);
    }

    const watch = [executable(policy, "waitForExecutable", this.host.path), r.kind, String(r.number), "-R", repo, "--timeout", String(r.timeout_s)];
    const auth = [gh, "api", "--method", "GET", "rate_limit", "--jq", ".rate.remaining"];
    const validator = dcg();
    for (const argv of [watch, auth]) await dcgClears(validator, quote(argv));
    if (!ok(await host(auth))) refuse("github-auth", "GitHub auth pre-check failed; the gh-token host service may be unavailable");
    const path = statusPath(policy.watchStatusDir, repo, r.kind, r.number);
    ensureStatusDir(policy.watchStatusDir, path.slice(0, path.lastIndexOf("/")));
    this.watches.start(`${repo} ${r.kind} ${r.number}`, watch, env, path, {
      state: "watching", kind: r.kind, repo, number: r.number, watch_id: randomUUID().replaceAll("-", ""),
      started_at: Math.floor(Date.now() / 1000), timeout_s: r.timeout_s,
    });
    return text(`Started host watch for ${r.kind} ${r.number} in ${repo}.\nStatus file: ${path}\n` +
      `Next: run ~/.claude/scripts/wait-for ${r.kind} ${r.number} -R ${repo} with Bash run_in_background; without host GitHub auth it waits on this file.`);
  }
}

type Aux = (worktree: string, sub: readonly string[], gitDir?: string) => Promise<RunResult>;

/** Refuses paths whose edits git stash cannot see: assume-unchanged and skip-worktree hide them from a backup. */
async function checkIndexFlags(operation: string, aux: Aux, worktree: string, paths: readonly string[], gitDir?: string): Promise<RunResult | undefined> {
  const r = await aux(worktree, ["ls-files", "-v", "-z", "--", ...paths], gitDir);
  if (!ok(r)) return r;
  const flagged = r.stdout.split("\0").filter((rec) => rec.length >= 3 && rec[1] === " " && /[a-zS]/.test(rec[0]!)).map((rec) => rec.slice(2));
  if (flagged.length) {
    refuse("index-flags", `${operation} refuses paths marked assume-unchanged or skip-worktree: ${listed(flagged)}; clear the index flags first`);
  }
  return undefined;
}

const listed = (paths: readonly string[]): string =>
  paths.slice(0, 20).map((p) => JSON.stringify(p)).join(", ") + (paths.length > 20 ? `, and ${paths.length - 20} more` : "");

/** Restores paths only after storing their tracked changes as a stash; untracked targets are refused. */
async function restore(r: GitOf<"restore">, id: Identity, aux: Aux, main: () => Promise<RunResult>): Promise<RunResult> {
  const at = id.worktree;
  if (r.side) {
    const unmerged = await aux(at, ["ls-files", "--unmerged", "-z", "--", ...r.paths]);
    if (!ok(unmerged)) return unmerged;
    const conflicted = new Set(unmerged.stdout.split("\0").filter((rec) => rec.includes("\t")).map((rec) => rec.slice(rec.indexOf("\t") + 1)));
    const clean = r.paths.filter((p) => !conflicted.has(p));
    if (clean.length) refuse("restore-not-unmerged", `restore side refused paths that are not unmerged: ${listed(clean)}`);
    return main();
  }
  const flagged = await checkIndexFlags("restore", aux, at, r.paths);
  if (flagged) return flagged;
  const others = await aux(at, ["ls-files", "--others", "-z", "--", ...r.paths]);
  if (!ok(others)) return others;
  const untracked = others.stdout.split("\0").filter(Boolean);
  if (untracked.length) refuse("restore-untracked", `restore would overwrite untracked files: ${listed(untracked)}; move or add them first`);
  const created = await aux(at, ["stash", "create"]);
  if (!ok(created)) return created;
  const backup = created.stdout.trim();
  if (!backup) return main();
  if (!/^[0-9a-f]{40,64}$/.test(backup)) refuse("restore-backup", "git stash create returned an invalid commit id; restore not run");
  const stored = await aux(at, ["stash", "store", "--message", `git-broker restore backup: ${r.paths.join(", ").slice(0, 200)}`, backup]);
  if (!ok(stored)) return withNote(stored, "restore not run because storing its backup failed");
  return withNote(await main(), `[git-broker] restore backup: stash@{0} (${backup})`);
}

/** Removes another linked worktree, refusing ignored files and hidden edits, backing up first when forced. */
async function removeWorktree(r: GitOf<"worktree_remove">, id: Identity, aux: Aux, main: () => Promise<RunResult>): Promise<RunResult> {
  const target = r.worktree_path;
  // Every step names the trusted administrative directory, never the target's own .git.
  const admin = trustedAdminDir(id, target);
  const status = await aux(target, ["status", "--porcelain", "--ignored", "--untracked-files=all", "-z"], admin);
  if (!ok(status)) return status;
  const ignored = status.stdout.split("\0").filter((rec) => rec.startsWith("!! ")).map((rec) => rec.slice(3));
  if (ignored.length) refuse("ignored-files", `worktree_remove refuses ignored files: ${listed(ignored)}; delete ignored files first`);
  const flagged = await checkIndexFlags("worktree_remove", aux, target, [], admin);
  if (flagged) return flagged;
  if (!r.force) return main();
  const backup = await aux(target, ["stash", "push", "--include-untracked", "--message", `git-broker worktree_remove backup: ${target}`], admin);
  if (!ok(backup)) return backup;
  const result = await main();
  return backup.stdout.includes("No local changes to save") ? result : withNote(result, "[git-broker] worktree_remove backup: stash@{0}");
}

async function answer(call: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof Refusal) return failure(`git-broker refused [${e.code}]: ${e.message}`);
    throw e;
  }
}

export function createServer(deps: Deps = defaults()): McpServer {
  const broker = new Broker(deps);
  const server = new McpServer({ name: "git-broker", version: "2.0.0" });
  server.registerTool("git", { description: GIT_DESCRIPTION, inputSchema: GitInput }, (args, ctx) => answer(() => broker.git(args, ctx.mcpReq.signal)));
  server.registerTool("github", { description: GITHUB_DESCRIPTION, inputSchema: GithubInput }, (args, ctx) => answer(() => broker.github(args, ctx.mcpReq.signal)));
  // Live watches end with the broker, each marked stopped so wait-for does not wait on it.
  process.stdin.once("end", () => broker.watches.shutdown());
  for (const [name, number] of [["SIGTERM", 15], ["SIGINT", 2], ["SIGHUP", 1]] as const) {
    process.once(name, () => {
      broker.watches.shutdown();
      process.exit(128 + number);
    });
  }
  return server;
}

if (import.meta.main) serve(() => createServer());
