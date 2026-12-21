import { isAbsolute, resolve } from "node:path";

import * as z from "zod";

import { resolveNearest } from "../lib/paths.mts";
import { redact } from "../lib/redact.mts";

export const MAX_TIMEOUT_MS = 600_000;
export const DEFAULT_TIMEOUT_MS = 120_000;
const OUTPUT_LIMIT_CHARS = 60_000;
const MAX_ID = 10 ** 12;
export const PROTECTED_BRANCHES: readonly string[] = ["main", "master"];

const unique = (values: readonly string[]): boolean => new Set(values).size === values.length;

// Python's Path.resolve(strict=False): normalized, existing symlinks followed.
const absolutePath = z.string().refine(isAbsolute, "must be an absolute path").transform((p) => resolveNearest(resolve(p)));
const pathList = z.array(absolutePath).nonempty().refine(unique, "contains duplicates");
const nameList = z.array(z.string().min(1)).nonempty().refine(unique, "contains duplicates");

/** A policy path; a leading %t component is this uid's /run/user dir, never taken from the environment. */
const runtimePath = z.string().transform((p) => (p === "%t" || p.startsWith("%t/") ? `/run/user/${process.getuid?.()}${p.slice(2)}` : p)).pipe(absolutePath);
const boundedName = z.string().max(320).refine((v) => v.trim() !== "" && !/[\0\n]/.test(v), "must be one non-empty line");

export const Policy = z.strictObject({
  version: z.literal(1),
  repositoryRoots: pathList,
  metadataRoots: pathList,
  protectedWorktrees: pathList,
  worktreeCreationRoots: pathList,
  allowedRemoteHosts: nameList,
  allowedRemoteSchemes: nameList,
  gitExecutable: z.string().min(1),
  bubblewrapExecutable: z.string().min(1),
  validatorExecutable: z.string().min(1),
  credentialHelperExecutable: z.string().min(1),
  githubCliExecutable: z.string().min(1),
  waitForExecutable: z.string().refine(isAbsolute, "must be an absolute path"),
  watchStatusDir: runtimePath,
  githubHostTokenDir: runtimePath,
  sshKnownHostsFile: runtimePath,
  trustedHooksDir: runtimePath,
  commitUserName: boundedName,
  commitUserEmail: boundedName,
  discoveryTimeoutMs: z.int().positive(),
  maxTimeoutMs: z.int().positive().max(MAX_TIMEOUT_MS),
  outputLimitChars: z.int().positive().max(OUTPUT_LIMIT_CHARS),
});
export type Policy = z.output<typeof Policy>;
export const PolicyFile = z.strictObject({ gitBroker: Policy });

// --- request fields -------------------------------------------------------

const UNSAFE_REF = (v: string): boolean => /\.\.|\/\/|@\{|\\/.test(v) || /(?:[./]|\.lock)$/.test(v);

const branchName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/)
  .refine((v) => !UNSAFE_REF(v) && !v.includes("/./"), "must be a safe local Git branch name");
/** A ref name or object id, optionally followed by ~N / ^N ancestry steps. */
const revision = z.string().max(240).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*(?:[~^][0-9]{0,3})*$/)
  .refine((v) => !UNSAFE_REF(v), "must be a bounded Git revision (ref or id, ~N/^N allowed)");
const notProtected = (v: string): boolean => !PROTECTED_BRANCHES.includes(v);

/** Free text that is not blank, has no NUL, and carries no recognizable secret. */
const text = (limit: number, oneLine = false) => z.string().max(limit)
  .refine((v) => v.trim() !== "" && !v.includes("\0") && !(oneLine && /[\r\n]/.test(v)), oneLine ? "must be one non-empty line" : "must be non-empty")
  .refine((v) => redact(v) === v, "contains a recognizable secret");

// Path segments as pathlib sees them: empty and "." segments vanish, so
// "src/" and "./a" are fine, while ".." or a .git component never is.
const relativePath = z.string().min(1).max(4096).refine((v) =>
  !v.includes("\0") && !isAbsolute(v) && !/^[-:]/.test(v) && !v.split("/").some((s) => s === ".." || s === ".git"),
"must be a relative path without '..' or .git, not starting with '-' or ':'");
const relativePaths = z.array(relativePath).min(1).max(500).refine(unique, "paths must not contain duplicates");

const repoPath = z.string().refine((v) => isAbsolute(v) && !v.includes("\0"), "must be an absolute path").transform((v) => resolve(v));
const timeout = z.int().min(1).max(MAX_TIMEOUT_MS).optional();

function op<O extends string, S extends z.ZodRawShape>(operation: O, shape: S) {
  return z.strictObject({ repo_path: repoPath, operation: z.literal(operation), timeout, ...shape });
}

/** Rules between fields of one operation; `when` holds, or the request is refused with `message`. */
function rule<T>(when: (r: T) => boolean, message: string): z.core.CheckFn<T> {
  return (ctx) => {
    if (!when(ctx.value)) ctx.issues.push({ code: "custom", message, input: ctx.value });
  };
}
const has = (v: unknown): boolean => v !== undefined;

const sequencer = <O extends string, S extends z.ZodRawShape>(operation: O, actions: readonly [string, ...string[]], start: S, needs: keyof S & string) =>
  op(operation, { action: z.enum(actions).default("start"), ...start }).check(rule(
    (r: Record<string, unknown>) => r.action === "start" ? has(r[needs]) : Object.keys(start).every((k) => !has(r[k])),
    `${operation} start needs ${needs}; continue/abort/skip take no ${Object.keys(start).join(", ")}`));

const GIT_OPERATIONS = [
  op("status", {}),
  op("diff", { paths: relativePaths.optional(), staged: z.boolean().default(false) }),
  op("log", { max_count: z.int().min(1).max(200).default(20) }),
  op("reflog", { ref: revision.optional(), max_count: z.int().min(1).max(200).default(20) }),
  op("branch", { action: z.enum(["delete", "rename"]), branch: branchName, new_branch: branchName.optional() })
    .check(rule((r) => r.action === "rename" ? has(r.new_branch) : !has(r.new_branch), "branch rename needs new_branch; delete takes none"))
    .check(rule((r) => notProtected(r.branch) && (r.new_branch === undefined || notProtected(r.new_branch)), "refusing to delete or rename from or to main/master")),
  op("add", { paths: relativePaths.optional(), all: z.boolean().default(false) })
    .check(rule((r) => has(r.paths) !== r.all, "add requires exactly one of non-empty paths or all=true")),
  op("unstage", { paths: relativePaths }),
  op("untrack", { paths: relativePaths }),
  op("restore", { paths: relativePaths, source: revision.optional(), side: z.enum(["ours", "theirs"]).optional() })
    .check(rule((r) => !(has(r.source) && has(r.side)), "restore source and side are mutually exclusive")),
  op("commit", {
    message: z.string().max(10_000).refine((v) => v.trim() !== "" && !v.includes("\0"), "commit message must be non-empty"),
    amend: z.boolean().default(false),
    all: z.boolean().default(false),
  }),
  op("stash", {
    action: z.enum(["push", "pop", "apply", "drop", "list", "show"]).default("push"),
    index: z.int().min(0).max(999).optional(),
    include_untracked: z.boolean().optional(),
    message: text(500, true).optional(),
  }).check(rule((r) => r.action === "push" ? !has(r.index) : !has(r.include_untracked) && !has(r.message) && (r.action !== "list" || !has(r.index)),
    "stash push takes include_untracked and message; list takes nothing; pop/apply/drop/show take only index")),
  op("reset", { mode: z.enum(["soft", "mixed"]).default("mixed"), target: revision }),
  sequencer("rebase", ["start", "continue", "abort", "skip"], { onto: revision.optional() }, "onto"),
  sequencer("merge", ["start", "continue", "abort"], {
    ref: revision.optional(), ff_mode: z.enum(["default", "ff_only", "no_ff"]).optional(), message: text(10_000).optional(),
  }, "ref").check(rule((r) => !(r.ff_mode === "ff_only" && has(r.message)), "a fast-forward-only merge takes no message")),
  sequencer("cherry_pick", ["start", "continue", "abort", "skip"], { commits: z.array(revision).min(1).max(50).optional() }, "commits"),
  sequencer("revert", ["start", "continue", "abort", "skip"], { commits: z.array(revision).min(1).max(50).optional() }, "commits"),
  op("tag", { name: branchName, target: revision.optional(), message: text(10_000).optional() }),
  op("clone", { url: z.string() }),
  op("fetch", { remote: z.literal("origin").default("origin") }),
  op("pull", { remote: z.literal("origin").default("origin") }),
  op("push", { remote: z.literal("origin").default("origin") }),
  op("remote_branch_delete", { branch: branchName.refine(notProtected, "refusing to delete protected remote branch main/master") }),
  op("switch", { branch: branchName.optional(), create: z.boolean().optional(), force_create: z.boolean().optional(), detach: z.boolean().optional(), start_point: revision.optional() })
    .check(rule((r) => r.detach ? !has(r.branch) && !has(r.create) && !has(r.force_create) : has(r.branch) && !(r.create && r.force_create) && (!has(r.start_point) || !!(r.create || r.force_create)),
      "switch takes branch (with create or force_create, not both, for start_point) or detach alone")),
  op("worktree_add", { worktree_path: repoPath, branch: branchName.optional(), start_point: revision.optional(), create: z.boolean().optional(), detach: z.boolean().optional() })
    .check(rule((r) => r.detach ? !has(r.branch) && !has(r.create) : has(r.branch) && (!has(r.start_point) || r.create !== false),
      "worktree_add takes branch (start_point only when create, the default) or detach without branch/create")),
  op("worktree_remove", { worktree_path: repoPath, force: z.boolean().default(false) }),
] as const;

export const GitRequest = z.discriminatedUnion("operation", GIT_OPERATIONS);
export type GitRequest = z.output<typeof GitRequest>;
export type GitOperation = GitRequest["operation"];
export type GitOf<O extends GitOperation> = Extract<GitRequest, { operation: O }>;

const id = z.int().min(1).max(MAX_ID);
const github = <O extends string, S extends z.ZodRawShape>(operation: O, shape: S) => op(operation, shape);
const GITHUB_OPERATIONS = [
  github("watch", { kind: z.enum(["pr", "run"]), number: id, timeout_s: z.int().min(60).max(21_600).default(3_600) }),
  github("update_branch", { number: id }),
  github("rerun", { run_id: id, failed_only: z.boolean().default(false) }),
  github("repo_settings", { kind: z.enum(["rulesets", "branch_protection", "branch_rules"]), branch: branchName.optional(), ruleset_id: id.optional() })
    .check(rule((r) => r.kind === "rulesets" ? !has(r.branch) : has(r.branch) && !has(r.ruleset_id),
      "repo_settings rulesets takes only ruleset_id; branch_protection and branch_rules take only branch")),
] as const;

export const GithubRequest = z.discriminatedUnion("operation", GITHUB_OPERATIONS);
export type GithubRequest = z.output<typeof GithubRequest>;

// --- what tools/list shows ------------------------------------------------
// One flat object per tool: the model API takes no top-level union, so the
// listed schema names every field and the union above does the validating.

/** Each operation and the fields it takes beyond repo_path, operation and timeout. */
function guide(operations: readonly { shape: z.ZodRawShape }[]): string {
  return operations.map(({ shape }) => {
    const name = (shape.operation as z.ZodLiteral<string>).value;
    const fields = Object.keys(shape).filter((k) => !["repo_path", "operation", "timeout"].includes(k)).sort();
    return `- ${name}: ${fields.join(", ") || "(no extra fields)"}`;
  }).join("\n");
}

const operationName = (operations: readonly { shape: z.ZodRawShape }[]) =>
  z.enum(operations.map(({ shape }) => (shape.operation as z.ZodLiteral<string>).value) as [string, ...string[]]);

const listedTimeout = z.int().min(1).max(MAX_TIMEOUT_MS).optional().describe("Milliseconds (not seconds); default 120000");

const GitFields = z.strictObject({
  repo_path: z.string().describe("Absolute path to the selected Git worktree (for clone: the new checkout directory)"),
  operation: operationName(GIT_OPERATIONS),
  paths: z.array(z.string()).optional().describe("Relative paths for add, unstage, untrack, restore or diff"),
  all: z.boolean().optional(),
  message: z.string().optional(),
  amend: z.boolean().optional(),
  remote: z.string().optional(),
  branch: z.string().optional(),
  create: z.boolean().optional(),
  force_create: z.boolean().optional(),
  detach: z.boolean().optional(),
  start_point: z.string().optional(),
  worktree_path: z.string().optional(),
  action: z.string().optional(),
  new_branch: z.string().optional(),
  force: z.boolean().optional(),
  source: z.string().optional(),
  side: z.enum(["ours", "theirs"]).optional(),
  index: z.int().min(0).optional(),
  include_untracked: z.boolean().optional(),
  mode: z.enum(["soft", "mixed"]).optional(),
  target: z.string().optional(),
  onto: z.string().optional(),
  ref: z.string().optional(),
  ff_mode: z.enum(["default", "ff_only", "no_ff"]).optional(),
  commits: z.array(z.string()).optional(),
  name: z.string().optional(),
  url: z.string().optional(),
  staged: z.boolean().optional(),
  max_count: z.int().min(1).max(200).optional(),
  timeout: listedTimeout,
});

const GithubFields = z.strictObject({
  repo_path: z.string(),
  operation: operationName(GITHUB_OPERATIONS),
  timeout: listedTimeout,
  kind: z.enum(["pr", "run", "rulesets", "branch_protection", "branch_rules"]).optional(),
  number: z.int().min(1).max(MAX_ID).optional(),
  timeout_s: z.int().min(60).max(21_600).optional(),
  run_id: z.int().min(1).max(MAX_ID).optional(),
  failed_only: z.boolean().optional(),
  branch: z.string().optional(),
  ruleset_id: z.int().min(1).optional(),
});

/** Validates with `validator`, lists as `listed`. */
function listedAs<V extends z.ZodType>(validator: V, listed: z.ZodType): { "~standard": V["~standard"] } {
  return { "~standard": { ...validator["~standard"], jsonSchema: listed["~standard"].jsonSchema } };
}

export const GitInput = listedAs(GitRequest, GitFields);
export const GithubInput = listedAs(GithubRequest, GithubFields);

export const GIT_DESCRIPTION =
  "Runs one policy-approved Git operation in a validated repository. The tool accepts structured fields only, " +
  "never shell text or raw argv. Every call takes repo_path, operation and optional timeout; each operation " +
  `accepts only the extra fields listed for it:\n${guide(GIT_OPERATIONS)}\n` +
  "Notes: clone's repo_path is the new checkout directory. push and pull act on the current branch and record no upstream. " +
  "stash action: push|pop|apply|drop|list|show (index = stash@{n}). rebase/merge/cherry_pick/revert action: " +
  "start|continue|abort (and skip except for merge); resolve conflicts by editing files, add, then action=continue. " +
  "worktree_add create defaults true; detach conflicts with branch/create. switch create, force_create and detach are exclusive. " +
  "restore stores tracked changes before replacing paths; side selects ours or theirs for unmerged paths. " +
  "branch action: delete|rename. merge ff_mode: default|ff_only|no_ff. reset mode: soft|mixed (no hard).";

export const GITHUB_DESCRIPTION =
  "Runs one closed, policy-approved GitHub operation for the repository derived from the checkout's validated origin " +
  "fetch URL. Calls take repo_path, operation and optional timeout. Extra fields by operation: " +
  `${guide(GITHUB_OPERATIONS).replaceAll("\n", "; ").replaceAll("- ", "")}. ` +
  "No caller URL, endpoint, method, header, jq expression, or raw flag is accepted.";
