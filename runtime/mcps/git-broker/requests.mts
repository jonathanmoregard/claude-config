// The closed request surface: which fields each operation takes and what each
// field may hold. Validation never touches repository state.
import { BrokerError, DEFAULT_TIMEOUT_MS, type GitPolicy } from "./policy.mts";
import { isAbs, isInt, normpath, pathParts, pathWithin, pyLen, pyRepr, pyReprStr, pyStrip, realpath } from "./py.mts";
import { redactSecrets } from "./redact.mts";
import { validateRemoteUrl } from "./remote.mts";

export const GIT_OPERATION_FIELDS = {
  status: [],
  diff: ["paths", "staged"],
  log: ["max_count"],
  reflog: ["ref", "max_count"],
  branch: ["action", "branch", "new_branch"],
  add: ["paths", "all"],
  unstage: ["paths"],
  untrack: ["paths"],
  restore: ["paths", "source", "side"],
  commit: ["message", "amend", "all"],
  stash: ["action", "index", "include_untracked", "message"],
  reset: ["mode", "target"],
  rebase: ["action", "onto"],
  merge: ["action", "ref", "ff_mode", "message"],
  cherry_pick: ["action", "commits"],
  revert: ["action", "commits"],
  tag: ["name", "target", "message"],
  clone: ["url"],
  fetch: ["remote"],
  pull: ["remote"],
  push: ["remote"],
  remote_branch_delete: ["branch"],
  switch: ["branch", "create", "force_create", "detach", "start_point"],
  worktree_add: ["worktree_path", "branch", "start_point", "create", "detach"],
  worktree_remove: ["worktree_path", "force"],
} as const satisfies Record<string, readonly string[]>;

export type GitOperation = keyof typeof GIT_OPERATION_FIELDS;
export const GIT_OPERATIONS = Object.keys(GIT_OPERATION_FIELDS) as GitOperation[];
export const GIT_BASE_FIELDS = ["repo_path", "operation", "timeout"] as const;
export const NETWORK_GIT_OPERATIONS: ReadonlySet<string> = new Set(["clone", "fetch", "pull", "push", "remote_branch_delete"]);
/** Operations whose sandbox mounts the current worktree read-only. */
export const READ_ONLY_WORKTREE_OPERATIONS: ReadonlySet<string> = new Set([
  "fetch", "reflog", "branch", "worktree_add", "worktree_remove", "remote_branch_delete",
]);
/** Operations that need no current branch and change nothing local, so they may run from a protected primary checkout. */
export const PROTECTED_WORKTREE_OPERATIONS: ReadonlySet<string> = new Set([
  "status", "diff", "log", "reflog", "fetch", "worktree_add", "worktree_remove",
]);
export const SEQUENCER_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  rebase: ["start", "continue", "abort", "skip"],
  merge: ["start", "continue", "abort"],
  cherry_pick: ["start", "continue", "abort", "skip"],
  revert: ["start", "continue", "abort", "skip"],
};
const STASH_ACTIONS = ["push", "pop", "apply", "drop", "list", "show"];
export const PROTECTED_REMOTE_BRANCHES: ReadonlySet<string> = new Set(["main", "master"]);
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const REVISION_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*(?:[~^][0-9]{0,3})*$/;

export const GITHUB_OPERATION_FIELDS = {
  watch: ["kind", "number", "timeout_s"],
  update_branch: ["number"],
  rerun: ["run_id", "failed_only"],
  repo_settings: ["kind", "branch", "ruleset_id"],
} as const satisfies Record<string, readonly string[]>;
export type GithubOperation = keyof typeof GITHUB_OPERATION_FIELDS;
export const GITHUB_OPERATIONS = Object.keys(GITHUB_OPERATION_FIELDS) as GithubOperation[];

export interface GitRequest {
  repo_path: string;
  operation: GitOperation;
  timeout: number;
  paths?: readonly string[];
  staged?: boolean;
  max_count?: number;
  ref?: string;
  action?: string;
  branch?: string;
  new_branch?: string;
  all?: boolean;
  source?: string;
  side?: string;
  message?: string;
  amend?: boolean;
  index?: number;
  include_untracked?: boolean;
  mode?: string;
  target?: string;
  onto?: string;
  ff_mode?: string;
  commits?: readonly string[];
  name?: string;
  url?: string;
  remote?: string;
  worktree_path?: string;
  force?: boolean;
  detach?: boolean;
  create?: boolean;
  force_create?: boolean;
  start_point?: string;
}

export interface GithubRequest {
  repo_path: string;
  operation: GithubOperation;
  timeout: number;
  kind?: string;
  number?: number;
  timeout_s?: number;
  run_id?: number;
  failed_only?: boolean;
  branch?: string;
  ruleset_id?: number;
}

type Args = Record<string, unknown>;
const has = (args: Args, field: string): boolean => Object.hasOwn(args, field);
const sorted = (xs: Iterable<string>): string[] => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const UNSAFE_REF_SHAPE = (v: string): boolean =>
  v.startsWith("-") || v.endsWith(".") || v.endsWith("/") || v.endsWith(".lock")
  || v.includes("..") || v.includes("//") || v.includes("@{");

export function validateBranch(value: unknown, field = "branch"): string {
  if (typeof value !== "string" || !BRANCH_RE.test(value)
    || UNSAFE_REF_SHAPE(value) || value.includes("\\")
    || value.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new BrokerError(`${field} must be a safe local Git branch name`);
  }
  return value;
}

export function validateStartPoint(value: unknown): string {
  if (typeof value !== "string" || !value || pyLen(value) > 240
    || value.includes("\0") || UNSAFE_REF_SHAPE(value) || value.includes("\\") || !REVISION_RE.test(value)) {
    throw new BrokerError("start_point must be a bounded Git ref name");
  }
  return value;
}

/** A ref name or object id, optionally followed by ~N / ^N ancestry steps. */
export function validateRevision(value: unknown, field: string): string {
  if (typeof value !== "string" || !value || pyLen(value) > 240 || UNSAFE_REF_SHAPE(value) || !REVISION_RE.test(value)) {
    throw new BrokerError(`${field} must be a bounded Git revision (ref or id, ~N/^N allowed)`);
  }
  return value;
}

function validateText(value: unknown, field: string, limit: number, oneLine = false): string {
  if (typeof value !== "string" || !pyStrip(value) || value.includes("\0") || pyLen(value) > limit
    || (oneLine && (value.includes("\n") || value.includes("\r")))) {
    throw new BrokerError(`${field} must be ${oneLine ? "one non-empty line" : "non-empty"} and at most ${limit} characters`);
  }
  if (redactSecrets(value) !== value) throw new BrokerError(`${field} contains a recognizable secret`);
  return value;
}

function validateBool(args: Args, field: string, fallback = false): boolean {
  const value = has(args, field) ? args[field] : fallback;
  if (typeof value !== "boolean") throw new BrokerError(`${field} must be a boolean`);
  return value;
}

function validateInt(args: Args, field: string, low: number, high: number, fallback?: number): number {
  const value = has(args, field) ? args[field] : fallback;
  if (!isInt(value) || value < low || value > high) throw new BrokerError(`${field} must be an integer from ${low} to ${high}`);
  return value;
}

function validateChoice(args: Args, field: string, choices: readonly string[], fallback: string): string {
  const value = has(args, field) ? args[field] : fallback;
  if (typeof value !== "string" || !choices.includes(value)) {
    throw new BrokerError(`${field} must be one of: ${sorted(choices).join(", ")}`);
  }
  return value;
}

export function validateWorktreePath(value: unknown, policy: GitPolicy): string {
  if (typeof value !== "string" || !value || value.includes("\0") || !isAbs(value)) {
    throw new BrokerError("worktree_path must be an absolute path");
  }
  const lexical = normpath(value);
  const resolved = realpath(lexical);
  if (lexical !== resolved || !pathWithin(resolved, policy.worktreeCreationRoots)) {
    throw new BrokerError("worktree_path must be canonical and under an allowed root");
  }
  if (policy.worktreeCreationRoots.includes(resolved)) {
    throw new BrokerError("worktree_path must name a directory below an allowed root");
  }
  return resolved;
}

export function validateRelativePaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 500) {
    throw new BrokerError("paths must be a non-empty list with at most 500 entries");
  }
  const result: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string" || !raw || pyLen(raw) > 4096 || raw.includes("\0")) {
      throw new BrokerError("each path must be a bounded non-empty string");
    }
    if (isAbs(raw) || raw.startsWith("-") || raw.startsWith(":")
      || pathParts(raw).some((part) => part === "" || part === "." || part === ".." || part === ".git")) {
      throw new BrokerError(`unsafe Git path argument: ${pyReprStr(raw)}`);
    }
    result.push(raw);
  }
  if (new Set(result).size !== result.length) throw new BrokerError("paths must not contain duplicates");
  return result;
}

function validateRepoPath(args: Args): string {
  const raw = args["repo_path"];
  if (typeof raw !== "string" || !raw || raw.includes("\0") || !isAbs(raw)) {
    throw new BrokerError("repo_path must be an absolute path");
  }
  return normpath(raw);
}

function validateTimeout(args: Args, policy: GitPolicy): number {
  const timeout = has(args, "timeout") ? args["timeout"] : Math.min(DEFAULT_TIMEOUT_MS, policy.maxTimeoutMs);
  if (!isInt(timeout) || timeout < 1 || timeout > policy.maxTimeoutMs) {
    throw new BrokerError(`timeout must be an integer from 1 to ${policy.maxTimeoutMs}`);
  }
  return timeout;
}

function rejectUnexpected(args: Args, operation: string, fields: readonly string[], base: readonly string[]): void {
  const allowed = new Set([...base, ...fields]);
  const unexpected = sorted(Object.keys(args).filter((k) => !allowed.has(k)));
  if (unexpected.length > 0) {
    const accepted = fields.length > 0 ? sorted(fields) : ["(none)"];
    throw new BrokerError(`unexpected fields for ${operation}: ${unexpected.join(", ")}; it accepts: ${accepted.join(", ")}`);
  }
}

/** Validate one typed broker request without touching repository state. */
export function validateGitRequest(input: unknown, policy: GitPolicy): GitRequest {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new BrokerError("Git broker arguments must be an object");
  }
  const args = input as Args;
  const op = args["operation"];
  if (typeof op !== "string" || !Object.hasOwn(GIT_OPERATION_FIELDS, op)) {
    throw new BrokerError(`unsupported Git operation: ${pyRepr(op)}`);
  }
  const operation = op as GitOperation;
  rejectUnexpected(args, operation, GIT_OPERATION_FIELDS[operation], GIT_BASE_FIELDS);
  const request: GitRequest = { repo_path: validateRepoPath(args), operation, timeout: validateTimeout(args, policy) };

  switch (operation) {
    case "diff":
      request.staged = validateBool(args, "staged");
      request.paths = has(args, "paths") ? validateRelativePaths(args["paths"]) : [];
      break;
    case "log":
      request.max_count = validateInt(args, "max_count", 1, 200, 20);
      break;
    case "reflog":
      request.max_count = validateInt(args, "max_count", 1, 200, 20);
      if (has(args, "ref")) request.ref = validateRevision(args["ref"], "ref");
      break;
    case "branch":
      validateBranchRequest(args, request);
      break;
    case "add": {
      const all = has(args, "all") ? args["all"] : false;
      if (typeof all !== "boolean") throw new BrokerError("add all must be a boolean");
      if (has(args, "paths") === all) throw new BrokerError("add requires exactly one of non-empty paths or all=true");
      request.all = all;
      request.paths = has(args, "paths") ? validateRelativePaths(args["paths"]) : [];
      break;
    }
    case "unstage":
    case "untrack":
      request.paths = validateRelativePaths(args["paths"]);
      break;
    case "restore":
      request.paths = validateRelativePaths(args["paths"]);
      if (has(args, "source") && has(args, "side")) throw new BrokerError("restore source and side are mutually exclusive");
      if (has(args, "source")) request.source = validateRevision(args["source"], "source");
      if (has(args, "side")) request.side = validateChoice(args, "side", ["ours", "theirs"], "ours");
      break;
    case "commit": {
      const message = args["message"];
      if (typeof message !== "string" || !pyStrip(message) || message.includes("\0") || pyLen(message) > 10_000) {
        throw new BrokerError("commit message must be non-empty and at most 10000 characters");
      }
      request.message = message;
      request.amend = validateBool(args, "amend");
      request.all = validateBool(args, "all");
      break;
    }
    case "stash":
      validateStashRequest(args, request);
      break;
    case "reset":
      request.mode = validateChoice(args, "mode", ["soft", "mixed"], "mixed");
      request.target = validateRevision(args["target"], "target");
      break;
    case "rebase":
    case "merge":
    case "cherry_pick":
    case "revert":
      validateSequencerRequest(args, request, operation);
      break;
    case "tag":
      request.name = validateBranch(args["name"], "name");
      if (has(args, "target")) request.target = validateRevision(args["target"], "target");
      if (has(args, "message")) request.message = validateText(args["message"], "tag message", 10_000);
      break;
    case "clone":
      request.url = validateRemoteUrl(args["url"], policy);
      break;
    case "fetch":
    case "pull":
    case "push": {
      const remote = has(args, "remote") ? args["remote"] : "origin";
      if (remote !== "origin") throw new BrokerError("network Git operations allow only the origin remote");
      request.remote = remote;
      break;
    }
    case "remote_branch_delete": {
      const branch = validateBranch(args["branch"]);
      if (PROTECTED_REMOTE_BRANCHES.has(branch)) {
        throw new BrokerError(`refusing to delete protected remote branch ${pyReprStr(branch)}`);
      }
      request.branch = branch;
      break;
    }
    case "worktree_remove":
      request.worktree_path = validateWorktreePath(args["worktree_path"], policy);
      request.force = validateBool(args, "force");
      break;
    case "switch":
      validateSwitchRequest(args, request);
      break;
    case "worktree_add":
      validateWorktreeAddRequest(args, request, policy);
      break;
    case "status":
      break;
  }
  return request;
}

function validateBranchRequest(args: Args, request: GitRequest): void {
  const action = validateChoice(args, "action", ["delete", "rename"], "");
  request.action = action;
  if (action === "delete" && has(args, "new_branch")) throw new BrokerError("branch delete takes no new_branch");
  const branch = validateBranch(args["branch"]);
  if (action === "delete") {
    if (PROTECTED_REMOTE_BRANCHES.has(branch)) throw new BrokerError(`refusing to delete protected branch ${pyReprStr(branch)}`);
    request.branch = branch;
    return;
  }
  const newBranch = validateBranch(args["new_branch"], "new_branch");
  if (PROTECTED_REMOTE_BRANCHES.has(branch) || PROTECTED_REMOTE_BRANCHES.has(newBranch)) {
    throw new BrokerError("refusing to rename from or to a protected branch");
  }
  request.branch = branch;
  request.new_branch = newBranch;
}

function validateStashRequest(args: Args, request: GitRequest): void {
  const action = validateChoice(args, "action", STASH_ACTIONS, "push");
  request.action = action;
  if (action === "push") {
    if (has(args, "index")) throw new BrokerError("stash push does not take index");
    request.include_untracked = validateBool(args, "include_untracked");
    if (has(args, "message")) request.message = validateText(args["message"], "stash message", 500, true);
    return;
  }
  if (has(args, "include_untracked") || has(args, "message")) {
    throw new BrokerError(`stash ${action} takes only index; include_untracked and message are for push`);
  }
  if (action === "list") {
    if (has(args, "index")) throw new BrokerError("stash list does not take index");
  } else request.index = validateInt(args, "index", 0, 999, 0);
}

function validateSequencerRequest(args: Args, request: GitRequest, operation: GitOperation): void {
  const action = validateChoice(args, "action", SEQUENCER_ACTIONS[operation] ?? [], "start");
  request.action = action;
  const startFields = GIT_OPERATION_FIELDS[operation].filter((f: string) => f !== "action");
  if (action !== "start") {
    const extra = sorted(startFields.filter((f: string) => has(args, f)));
    if (extra.length > 0) throw new BrokerError(`${operation} ${action} takes no ${extra.join(", ")}`);
  } else if (operation === "rebase") {
    request.onto = validateRevision(args["onto"], "onto");
  } else if (operation === "merge") {
    request.ref = validateRevision(args["ref"], "ref");
    request.ff_mode = validateChoice(args, "ff_mode", ["default", "ff_only", "no_ff"], "default");
    if (has(args, "message")) {
      if (request.ff_mode === "ff_only") throw new BrokerError("a fast-forward-only merge takes no message");
      request.message = validateText(args["message"], "merge message", 10_000);
    }
  } else {
    const commits = args["commits"];
    if (!Array.isArray(commits) || commits.length < 1 || commits.length > 50) {
      throw new BrokerError("commits must be a list of 1 to 50 revisions");
    }
    request.commits = commits.map((commit: unknown) => validateRevision(commit, "commit"));
  }
}

function validateSwitchRequest(args: Args, request: GitRequest): void {
  const detach = validateBool(args, "detach");
  request.detach = detach;
  if (detach) {
    const conflicts = sorted(["branch", "create", "force_create"].filter((f) => has(args, f)));
    if (conflicts.length > 0) throw new BrokerError(`switch detach takes no ${conflicts.join(", ")}`);
    if (has(args, "start_point")) request.start_point = validateStartPoint(args["start_point"]);
    return;
  }
  request.branch = validateBranch(args["branch"]);
  const create = validateBool(args, "create");
  const forceCreate = validateBool(args, "force_create");
  if (create && forceCreate) throw new BrokerError("create and force_create are mutually exclusive");
  request.create = create;
  request.force_create = forceCreate;
  if (has(args, "start_point")) {
    if (!(create || forceCreate)) throw new BrokerError("start_point requires create=true, force_create=true, or detach=true");
    request.start_point = validateStartPoint(args["start_point"]);
  }
}

function validateWorktreeAddRequest(args: Args, request: GitRequest, policy: GitPolicy): void {
  request.worktree_path = validateWorktreePath(args["worktree_path"], policy);
  const detach = validateBool(args, "detach");
  request.detach = detach;
  if (detach) {
    const conflicts = sorted(["branch", "create"].filter((f) => has(args, f)));
    if (conflicts.length > 0) throw new BrokerError(`worktree_add detach takes no ${conflicts.join(", ")}`);
    if (has(args, "start_point")) request.start_point = validateStartPoint(args["start_point"]);
    return;
  }
  request.branch = validateBranch(args["branch"]);
  const create = validateBool(args, "create", true);
  request.create = create;
  if (has(args, "start_point")) {
    if (!create) throw new BrokerError("start_point requires create=true or detach=true");
    request.start_point = validateStartPoint(args["start_point"]);
  }
}

/** Validate the closed GitHub operation surface before repository discovery. */
export function validateGithubRequest(input: unknown, policy: GitPolicy): GithubRequest {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new BrokerError("GitHub broker arguments must be an object");
  }
  const args = input as Args;
  const op = args["operation"];
  if (typeof op !== "string" || !Object.hasOwn(GITHUB_OPERATION_FIELDS, op)) {
    throw new BrokerError(`unsupported GitHub operation: ${pyRepr(op)}`);
  }
  const operation = op as GithubOperation;
  rejectUnexpected(args, operation, GITHUB_OPERATION_FIELDS[operation], GIT_BASE_FIELDS);
  const request: GithubRequest = { repo_path: validateRepoPath(args), operation, timeout: validateTimeout(args, policy) };
  if (operation === "watch") {
    request.kind = validateChoice(args, "kind", ["pr", "run"], "");
    request.number = validateInt(args, "number", 1, 10 ** 12);
    request.timeout_s = validateInt(args, "timeout_s", 60, 21_600, 3_600);
  } else if (operation === "update_branch") {
    request.number = validateInt(args, "number", 1, 10 ** 12);
  } else if (operation === "rerun") {
    request.run_id = validateInt(args, "run_id", 1, 10 ** 12);
    request.failed_only = validateBool(args, "failed_only");
  } else {
    request.kind = validateChoice(args, "kind", ["rulesets", "branch_protection", "branch_rules"], "");
    if (request.kind === "rulesets") {
      if (has(args, "branch")) throw new BrokerError("repo_settings rulesets refuses branch");
      if (has(args, "ruleset_id")) request.ruleset_id = validateInt(args, "ruleset_id", 1, 10 ** 12);
    } else {
      if (has(args, "ruleset_id")) throw new BrokerError(`repo_settings ${request.kind} refuses ruleset_id`);
      request.branch = validateBranch(args["branch"]);
    }
  }
  return request;
}

