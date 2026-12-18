// The two tools: authorize one structured request, run its fixed argv, and
// render the result the way callers parse it.
import { closeSync, rmdirSync } from "node:fs";
import { randomUUID } from "node:crypto";

import { checkDeniedByDcg, dcgCommandForGitRequest, isDcgExempt } from "./dcg.mts";
import {
  auxiliaryGitArgv, authorizeGitOperation, buildGitArgv, buildGitSandbox, buildGithubArgv, checkBranchRename,
  checkRemovableWorktree, type Discovery, discoverGitIdentity, finishBranchRename, finishWorktreeRemove, githubEnv,
  githubRepoFromOrigin, type GitIdentity, networkGitContext, prepareCloneTarget, prepareWorktreeTarget,
  resolveRequiredExecutable, runGitDiscovery, type TargetFs, trustedWorktreeAdminDir,
} from "./gitops.mts";
import { checkNixosPush } from "./nixos-gate.mts";
import { BrokerError, loadConfig, loadGitPolicy, OUTPUT_LIMIT_CHARS, type GitPolicy } from "./policy.mts";
import { runArgv, type RunArgv, type RunResult } from "./process.mts";
import { parentOf, pyHead, pyLen, pyReprStr, pyRstrip, pyStrip, shlexJoin, shlexQuote } from "./py.mts";
import { redactSecrets } from "./redact.mts";
import { type GitRequest, type GithubRequest, validateGitRequest, validateGithubRequest } from "./requests.mts";
import { type WatchRegistry, watchStatusPath, ensureOwnedWatchDirectory, type WatchStatus } from "./watch.mts";

export interface ToolResult { text: string; isError: boolean }

/** Side effects a test substitutes; production uses `defaultDeps`. */
export interface Deps {
  loadConfig: () => unknown;
  discovery: Discovery;
  runArgv: RunArgv;
  checkDcg: (command: string, validator: string) => Promise<string | null>;
  checkNixosPush: (command: string) => Promise<string | null>;
  registry: WatchRegistry;
  now: () => number;
  emptyGitConfig?: string;
  targetFs?: TargetFs;
}

export function defaultDeps(registry: WatchRegistry): Deps {
  return {
    loadConfig: () => loadConfig(),
    discovery: runGitDiscovery,
    runArgv: (argv, env, timeoutMs, opts) => runArgv(argv, env, timeoutMs, opts),
    checkDcg: checkDeniedByDcg,
    checkNixosPush,
    registry,
    now: Date.now,
  };
}

export function refused(reason: string): ToolResult {
  return { text: `[git-broker] ${reason}`, isError: true };
}

export function composeOutput(rc: number, stdout: string, stderr: string): ToolResult {
  const parts: string[] = [];
  if (stdout) parts.push(pyRstrip(stdout));
  if (stderr) parts.push(`--- stderr ---\n${pyRstrip(stderr)}`);
  parts.push(`--- exit ${rc} ---`);
  let combined = parts.join("\n");
  if (pyLen(combined) > OUTPUT_LIMIT_CHARS) combined = `${pyHead(combined, OUTPUT_LIMIT_CHARS)}\n[git-broker] output truncated`;
  return { text: redactSecrets(combined), isError: rc !== 0 };
}

const toTuple = (r: RunResult): [number, string, string] => [r.rc, r.stdout, r.stderr];

interface Step {
  request: GitRequest;
  identity: GitIdentity;
  policy: GitPolicy;
  deps: Deps;
  signal: AbortSignal | undefined;
  bindFds: number[];
}

/** One fixed argv under the request's standard repository sandbox. */
async function runContainedStep(step: Step, gitArgv: readonly string[]): Promise<[number, string, string]> {
  const { argv, env } = buildGitSandbox(step.request, step.identity, step.policy, gitArgv, {
    bindFds: step.bindFds, emptyGitConfig: step.deps.emptyGitConfig,
  });
  return toTuple(await step.deps.runArgv(argv, env, step.request.timeout, { passFds: step.bindFds, signal: step.signal }));
}

const reprList = (paths: readonly string[]): string => paths.map(pyReprStr).join(", ");
const isLower = (ch: string): boolean => ch !== ch.toUpperCase() && ch === ch.toLowerCase();

/**
 * Refuse paths whose edits git stash cannot see: assume-unchanged and
 * skip-worktree hide working-tree edits, so a backup taken before an
 * overwrite would silently miss them.
 */
async function checkIndexFlags(
  step: Step, operation: string, worktree: string, paths: readonly string[], gitDir?: string,
): Promise<[number, string, string]> {
  const argv = auxiliaryGitArgv(worktree, step.policy, ["ls-files", "-v", "-z", "--", ...paths], gitDir);
  const [rc, stdout, stderr] = await runContainedStep(step, argv);
  if (rc !== 0) return [rc, stdout, stderr];
  const flagged = stdout.split("\0")
    .filter((r) => r.length >= 3 && r[1] === " " && (isLower(r[0] ?? "") || r[0] === "S"))
    .map((r) => r.slice(2));
  if (flagged.length === 0) return [0, "", ""];
  let names = reprList(flagged.slice(0, 20));
  if (flagged.length > 20) names += `, and ${flagged.length - 20} more`;
  return [1, "", `${operation} refuses paths marked assume-unchanged or skip-worktree: ${names}; clear the index flags first`];
}

/** Refuse unbacked targets and store tracked changes before replacement. */
async function runRestoreWithBackup(step: Step): Promise<[number, string, string]> {
  const { request, identity, policy } = step;
  const paths = request.paths ?? [];
  if (request.side) {
    const unmergedArgv = auxiliaryGitArgv(identity.worktree, policy, ["ls-files", "--unmerged", "-z", "--", ...paths]);
    const [rc, stdout, stderr] = await runContainedStep(step, unmergedArgv);
    if (rc !== 0) return [rc, stdout, stderr];
    const unmerged = new Set(stdout.split("\0").filter((r) => r.includes("\t")).map((r) => r.slice(r.indexOf("\t") + 1)));
    const notUnmerged = paths.filter((p) => !unmerged.has(p));
    if (notUnmerged.length > 0) return [1, "", `restore side refused paths that are not unmerged: ${reprList(notUnmerged)}`];
    return runContainedStep(step, buildGitArgv(request, identity, policy));
  }

  let [rc, stdout, stderr] = await checkIndexFlags(step, "restore", identity.worktree, paths);
  if (rc !== 0) return [rc, stdout, stderr];

  [rc, stdout, stderr] = await runContainedStep(step, auxiliaryGitArgv(identity.worktree, policy, ["ls-files", "--others", "-z", "--", ...paths]));
  if (rc !== 0) return [rc, stdout, stderr];
  const untracked = stdout.split("\0").filter((p) => p);
  if (untracked.length > 0) return [1, "", `restore would overwrite untracked files: ${reprList(untracked)}; move or add them first`];

  [rc, stdout, stderr] = await runContainedStep(step, auxiliaryGitArgv(identity.worktree, policy, ["stash", "create"]));
  if (rc !== 0) return [rc, stdout, stderr];

  const backupId = pyStrip(stdout);
  let backupNote = "";
  if (backupId) {
    if (!/^[0-9a-f]{40,64}$/.test(backupId)) return [1, stdout, "git stash create returned an invalid commit id; restore not run"];
    const message = `git-broker restore backup: ${pyHead(paths.join(", "), 200)}`;
    const [storeRc, storeOut, storeErr] = await runContainedStep(
      step, auxiliaryGitArgv(identity.worktree, policy, ["stash", "store", "--message", message, backupId]),
    );
    if (storeRc !== 0) return [storeRc, storeOut, pyStrip(`${storeErr}\nrestore not run because storing its backup failed`)];
    backupNote = `[git-broker] restore backup: stash@{0} (${backupId})`;
  }

  [rc, stdout, stderr] = await runContainedStep(step, buildGitArgv(request, identity, policy));
  if (backupNote) stderr = pyStrip(`${stderr}\n${backupNote}`);
  return [rc, stdout, stderr];
}

/** Refuse target worktrees that contain ignored files. */
async function checkWorktreeRemoveIgnored(step: Step, adminDir: string): Promise<[number, string, string]> {
  const argv = auxiliaryGitArgv(
    step.request.worktree_path ?? "", step.policy,
    ["status", "--porcelain", "--ignored", "--untracked-files=all", "-z"], adminDir,
  );
  const [rc, stdout, stderr] = await runContainedStep(step, argv);
  if (rc !== 0) return [rc, stdout, stderr];
  const ignored = stdout.split("\0").filter((r) => r.startsWith("!! ")).map((r) => r.slice(3));
  if (ignored.length === 0) return [0, "", ""];
  let shown = reprList(ignored.slice(0, 20));
  if (ignored.length > 20) shown += `, and ${ignored.length - 20} more`;
  return [1, "", `worktree_remove refuses ignored files: ${shown}; delete ignored files first`];
}

/** Back up tracked and untracked changes visible to Git's stash machinery. */
async function runWorktreeRemoveBackup(step: Step, adminDir: string): Promise<[number, string, string, boolean]> {
  const target = step.request.worktree_path ?? "";
  const argv = auxiliaryGitArgv(
    target, step.policy, ["stash", "push", "--include-untracked", "--message", `git-broker worktree_remove backup: ${target}`], adminDir,
  );
  const [rc, stdout, stderr] = await runContainedStep(step, argv);
  return [rc, stdout, stderr, rc === 0 && !stdout.includes("No local changes to save")];
}

async function prepareExistingOperation(
  request: GitRequest, policy: GitPolicy, deps: Deps,
): Promise<{ identity: GitIdentity; remoteUrl: string | null; currentBranch: string | null; denial: string | null }> {
  const operation = request.operation;
  const identity = await discoverGitIdentity(request.repo_path, policy, deps.discovery);
  authorizeGitOperation(identity, operation, policy);
  if (operation === "push") {
    const denial = await deps.checkNixosPush(`git -C ${shlexQuote(identity.worktree)} push origin`);
    if (denial !== null) return { identity, remoteUrl: null, currentBranch: null, denial };
  }
  if (operation === "worktree_remove") {
    await checkRemovableWorktree(identity, request.worktree_path ?? "", policy, deps.discovery);
  }
  const { remoteUrl, currentBranch } = await networkGitContext(request, identity, policy, deps.discovery);
  return { identity, remoteUrl, currentBranch, denial: null };
}

/** Authorize and run one structured Git operation inside bubblewrap. */
export async function toolGit(args: unknown, deps: Deps, signal?: AbortSignal): Promise<ToolResult> {
  const policy = loadGitPolicy(deps.loadConfig());
  const request = validateGitRequest(args, policy);

  const verdictCommand = dcgCommandForGitRequest(request);
  if (!isDcgExempt(request)) {
    const validator = resolveRequiredExecutable(policy, "validatorExecutable");
    const reason = await deps.checkDcg(verdictCommand, validator);
    if (reason !== null) return refused(reason);
  }

  const operation = request.operation;
  let identity: GitIdentity | null = null;
  let remoteUrl: string | null = null;
  let currentBranch: string | null = null;
  if (operation === "clone") {
    remoteUrl = request.url ?? null;
  } else {
    const prepared = await prepareExistingOperation(request, policy, deps);
    if (prepared.denial !== null) return refused(prepared.denial);
    ({ identity, remoteUrl, currentBranch } = prepared);
    if (operation === "branch" && request.action === "rename") {
      const denial = await checkBranchRename(prepared.identity, request, policy, deps.discovery);
      if (denial !== null) return refused(denial);
    }
  }

  const createdTarget = operation === "clone"
    ? prepareCloneTarget(request, policy)
    : prepareWorktreeTarget(request, policy, deps.targetFs);
  let completed = false;
  const bindFds: number[] = [];
  try {
    let backupNote = "";
    let rc: number;
    let stdout: string;
    let stderr: string;
    let adminDir = "";
    if (identity !== null) {
      const step: Step = { request, identity, policy, deps, signal, bindFds };
      if (operation === "worktree_remove") {
        // Validated before any Git command touches the target; every
        // prerequisite names this trusted repository explicitly.
        adminDir = trustedWorktreeAdminDir(identity, request.worktree_path ?? "");
        [rc, stdout, stderr] = await checkWorktreeRemoveIgnored(step, adminDir);
        if (rc !== 0) return composeOutput(rc, stdout, stderr);
        [rc, stdout, stderr] = await checkIndexFlags(step, "worktree_remove", request.worktree_path ?? "", [], adminDir);
        if (rc !== 0) return composeOutput(rc, stdout, stderr);
        if (request.force === true) {
          const [brc, bout, berr, created] = await runWorktreeRemoveBackup(step, adminDir);
          if (brc !== 0) return composeOutput(brc, bout, berr);
          if (created) backupNote = "[git-broker] worktree_remove backup: stash@{0}";
        }
      }
      if (operation === "restore") {
        [rc, stdout, stderr] = await runRestoreWithBackup(step);
      } else {
        [rc, stdout, stderr] = await runMain(request, identity, policy, deps, signal, bindFds, remoteUrl, currentBranch);
      }
      if (operation === "worktree_remove") {
        [rc, stderr] = await finishWorktreeRemove(identity, request.worktree_path ?? "", policy, deps.discovery, rc, stderr);
        if (backupNote) stderr = pyStrip(`${stderr}\n${backupNote}`);
      } else if (operation === "branch" && request.action === "rename") {
        [rc, stderr] = await finishBranchRename(identity, request, policy, deps.discovery, rc, stderr);
      }
    } else {
      [rc, stdout, stderr] = await runMain(request, null, policy, deps, signal, bindFds, remoteUrl, currentBranch);
    }
    completed = rc === 0;
    return composeOutput(rc, stdout, stderr);
  } finally {
    for (const fd of bindFds) closeSync(fd);
    if (createdTarget !== null && !completed) {
      // A failed operation may have partly populated its target. Never clean
      // it recursively: a timeout is not a rollback.
      try { rmdirSync(createdTarget); } catch { /* left for the caller */ }
    }
  }
}

async function runMain(
  request: GitRequest, identity: GitIdentity | null, policy: GitPolicy, deps: Deps, signal: AbortSignal | undefined,
  bindFds: number[], remoteUrl: string | null, currentBranch: string | null,
): Promise<[number, string, string]> {
  const gitArgv = buildGitArgv(request, identity, policy, { remoteUrl, currentBranch });
  const { argv, env } = buildGitSandbox(request, identity, policy, gitArgv, {
    remoteUrl, bindFds, emptyGitConfig: deps.emptyGitConfig,
  });
  return toTuple(await deps.runArgv(argv, env, request.timeout, { passFds: bindFds, signal }));
}

async function startGithubWatch(
  request: GithubRequest, repo: string, policy: GitPolicy, deps: Deps, signal: AbortSignal | undefined,
): Promise<ToolResult> {
  const waitFor = resolveRequiredExecutable(policy, "waitForExecutable");
  const gh = resolveRequiredExecutable(policy, "githubCliExecutable");
  const validator = resolveRequiredExecutable(policy, "validatorExecutable");
  const kind = request.kind ?? "";
  const num = request.number ?? 0;
  const timeoutS = request.timeout_s ?? 0;
  const watchArgv = [waitFor, kind, String(num), "-R", repo, "--timeout", String(timeoutS)];
  const authArgv = [gh, "api", "--method", "GET", "rate_limit", "--jq", ".rate.remaining"];
  for (const argv of [watchArgv, authArgv]) {
    const denial = await deps.checkDcg(shlexJoin(argv), validator);
    if (denial !== null) return refused(denial);
  }
  const auth = await deps.runArgv(authArgv, githubEnv(), request.timeout, { cwd: "/", signal });
  if (auth.rc !== 0) {
    throw new BrokerError("GitHub auth pre-check failed; the gh-token host service may be unavailable");
  }
  const root = policy.watchStatusDir;
  const statusPath = watchStatusPath(root, repo, kind, num);
  ensureOwnedWatchDirectory(root, parentOf(statusPath));
  const watching: WatchStatus = {
    state: "watching",
    kind,
    repo,
    number: num,
    watch_id: randomUUID().replaceAll("-", ""),
    started_at: Math.floor(deps.now() / 1000),
    timeout_s: timeoutS,
  };
  await deps.registry.start([repo, kind, num], watchArgv, githubEnv(), root, statusPath, watching);
  const message = `Started host watch for ${kind} ${num} in ${repo}.\n`
    + `Status file: ${statusPath}\n`
    + `Next: run ~/.claude/scripts/wait-for ${kind} ${num} -R ${repo} `
    + "with Bash run_in_background; without host GitHub auth it waits on this file.";
  return composeOutput(0, message, "");
}

/** Authorize and run one fixed host-side GitHub operation. */
export async function toolGithub(args: unknown, deps: Deps, signal?: AbortSignal): Promise<ToolResult> {
  const policy = loadGitPolicy(deps.loadConfig());
  const request = validateGithubRequest(args, policy);
  const identity = await discoverGitIdentity(request.repo_path, policy, deps.discovery);
  const repo = await githubRepoFromOrigin(identity, policy, deps.discovery);
  if (request.operation === "watch") return startGithubWatch(request, repo, policy, deps, signal);
  const argv = buildGithubArgv(request, repo, policy);
  const validator = resolveRequiredExecutable(policy, "validatorExecutable");
  const denial = await deps.checkDcg(shlexJoin(argv), validator);
  if (denial !== null) return refused(denial);
  const done = await deps.runArgv(argv, githubEnv(), request.timeout, { cwd: "/", signal });
  return composeOutput(done.rc, done.stdout, done.stderr);
}
