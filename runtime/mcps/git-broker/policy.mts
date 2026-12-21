// Pure decisions: what a request may do and the exact argv it becomes.
// Nothing here touches the filesystem or starts a process.
import { relative, sep } from "node:path";

import { quote } from "shell-quote";

import { isInside } from "../lib/paths.mts";
import type { GitOf, GitRequest, GithubRequest, Policy } from "./schema.mts";

/** A request the broker will not run; `code` is stable, the message is for the model. */
export class Refusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function refuse(code: string, message: string): never {
  throw new Refusal(code, message);
}

export function boundary(detail: string): never {
  refuse("boundary", `BROKEN safety boundary: ${detail}`);
}

/** `path` is one of `roots` or below one. */
export function within(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => path === root || isInside(root, path));
}

export const NETWORK_OPERATIONS: ReadonlySet<string> = new Set(["clone", "fetch", "pull", "push", "remote_branch_delete"]);
const READ_ONLY_WORKTREE: ReadonlySet<string> = new Set(["fetch", "reflog", "branch", "worktree_add", "worktree_remove", "remote_branch_delete"]);
// Operations that need no current branch and change nothing local.
const PROTECTED_OK: ReadonlySet<string> = new Set(["status", "diff", "log", "reflog", "fetch", "worktree_add", "worktree_remove"]);

export function authorize(worktree: string, operation: string, policy: Policy): void {
  if (policy.protectedWorktrees.includes(worktree) && !PROTECTED_OK.has(operation)) {
    refuse("protected-worktree", `Git mutation denied in protected primary worktree: ${worktree}`);
  }
}

// --- remotes --------------------------------------------------------------

// Characters a GitHub remote needs. Anything else (whitespace, %, \, ?, #) is
// where URL parsers disagree with git and curl, so it never gets that far.
const URL_CHARS = /^[A-Za-z0-9._~:/@-]+$/;
const SCP = /^git@([A-Za-z0-9.-]+):(.*)$/;
const OWNER_REPO = /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Checks a remote URL against the policy; git is handed the string as given. */
export function checkRemoteUrl(url: string, policy: Policy): URL {
  const bad = (why: string): never => refuse("remote-url", `remote URL ${JSON.stringify(url)} ${why}`);
  if (url.length > 2048 || !URL_CHARS.test(url)) bad("is malformed");
  const scp = SCP.exec(url);
  const parsed = URL.parse(scp ? `ssh://git@${scp[1]}/${scp[2]}` : url) ?? bad("is malformed");
  const scheme = parsed.protocol.slice(0, -1);
  // WHATWG accepts `https:github.com/o/r`; git reads it as scp-style ssh to host `https`.
  if (!scp && !url.toLowerCase().startsWith(`${scheme}://`)) bad("is malformed");
  const host = parsed.hostname.toLowerCase();
  if (!policy.allowedRemoteSchemes.includes(scheme)) bad(`uses a scheme the policy does not allow: ${scheme}`);
  if (!policy.allowedRemoteHosts.includes(host)) bad(`names a host the policy does not allow: ${host}`);
  if (parsed.password) bad("carries credentials");
  if (scheme === "https" ? parsed.username !== "" || parsed.port !== "" : scheme !== "ssh" || parsed.username !== "git" || !["", "22"].includes(parsed.port)) {
    bad("must be https without userinfo or port, or ssh as git on port 22");
  }
  if (!OWNER_REPO.test(parsed.pathname)) bad("must name one owner/repository path");
  return parsed;
}

const GITHUB_OWNER = /^[a-z0-9][a-z0-9-]{0,38}$/;
const GITHUB_NAME = /^[a-z0-9._-]{1,100}$/;

/** owner/name, lower-cased, of a remote already passed by checkRemoteUrl. */
export function githubRepo(remote: URL): string {
  if (remote.hostname.toLowerCase() !== "github.com") refuse("origin-github", "origin must be hosted on github.com");
  const [owner = "", name = ""] = remote.pathname.slice(1).toLowerCase().replace(/\.git$/, "").split("/");
  if (!GITHUB_OWNER.test(owner) || !GITHUB_NAME.test(name) || name === "." || name === "..") {
    refuse("origin-github", "origin has an unsafe GitHub owner/repository path");
  }
  return `${owner}/${name}`;
}

// --- git argv -------------------------------------------------------------

export interface Identity {
  worktree: string;
  gitDir: string;
  commonDir: string;
}

/** Tells git which repository to use, so it never discovers one of its own or follows a commondir file. */
export function repositoryEnv(id: Identity): Record<string, string> {
  return { GIT_DIR: id.gitDir, GIT_COMMON_DIR: id.commonDir, GIT_WORK_TREE: id.worktree };
}

/** Runtime config every sandboxed git gets on its command line; repository config is hidden. */
export function fixedConfig(policy: Policy, credentialHelper: string): string[] {
  return [
    `core.hooksPath=${policy.trustedHooksDir}`,
    "core.fsmonitor=false",
    "core.pager=cat",
    "pager.status=false",
    "pager.diff=false",
    "commit.gpgSign=false",
    "tag.gpgSign=false",
    "credential.helper=",
    `credential.https://github.com.helper=!${credentialHelper} auth git-credential`,
    "protocol.allow=never",
    "protocol.ext.allow=never",
    "protocol.file.allow=never",
    "protocol.https.allow=always",
    "protocol.ssh.allow=always",
    "fetch.recurseSubmodules=false",
    "push.recurseSubmodules=no",
    "submodule.recurse=false",
    "remote.origin.uploadpack=git-upload-pack",
    "remote.origin.receivepack=git-receive-pack",
    `core.sshCommand=/run/current-system/sw/bin/ssh -F /dev/null -oBatchMode=yes -oUserKnownHostsFile=${policy.sshKnownHostsFile} -oGlobalKnownHostsFile=/etc/ssh/ssh_known_hosts`,
    "http.proxy=",
    `user.name=${policy.commitUserName}`,
    `user.email=${policy.commitUserEmail}`,
  ].flatMap((value) => ["-c", value]);
}

const stashRef = (index: number | undefined): string => `stash@{${index ?? 0}}`;

/** The subcommand of an operation, after git's location arguments. */
export function subcommand(r: GitRequest, branch?: string): string[] {
  switch (r.operation) {
    case "status": return ["status", "--short", "--branch"];
    case "diff": return ["diff", ...(r.staged ? ["--cached"] : []), ...(r.paths ? ["--", ...r.paths] : [])];
    case "log": return ["log", "--oneline", "--decorate=no", `--max-count=${r.max_count}`];
    case "reflog": return ["reflog", "show", `--max-count=${r.max_count}`, ...(r.ref ? [r.ref] : [])];
    case "branch": return r.action === "delete" ? ["branch", "--delete", r.branch] : ["branch", "--move", r.branch, r.new_branch!];
    case "add": return ["add", ...(r.all ? ["--all"] : ["--", ...r.paths!])];
    case "unstage": return ["restore", "--staged", "--", ...r.paths];
    case "untrack": return ["rm", "--cached", "-r", "--quiet", "--", ...r.paths];
    case "restore": return r.side
      ? ["checkout", `--${r.side}`, "--", ...r.paths]
      : ["restore", `--source=${r.source ?? "HEAD"}`, "--staged", "--worktree", "--", ...r.paths];
    case "commit": return ["commit", ...(r.amend ? ["--amend"] : []), ...(r.all ? ["--all"] : []), "--message", r.message];
    case "stash": return stash(r);
    case "reset": return ["reset", `--${r.mode}`, r.target, "--"];
    case "rebase": case "merge": case "cherry_pick": case "revert": return sequencer(r);
    case "tag": return ["tag", ...(r.message ? ["--annotate", "--message", r.message] : []), r.name, ...(r.target ? [r.target] : [])];
    case "clone": throw new Error("clone has no location");
    case "fetch": return ["fetch", "--prune", "--no-tags", "origin", "+refs/heads/*:refs/remotes/origin/*"];
    case "pull": return ["pull", "--ff-only", "--no-rebase", "--no-tags", "--no-recurse-submodules", "origin", `refs/heads/${branch}`];
    case "push": return ["push", "--porcelain", "origin", `refs/heads/${branch}:refs/heads/${branch}`];
    case "remote_branch_delete": return ["push", "--porcelain", "origin", `:refs/heads/${r.branch}`];
    case "switch": return switchArgs(r, ["--no-track"]);
    case "worktree_add": return worktreeAdd(r, ["--no-track"]);
    case "worktree_remove": return ["worktree", "remove", r.worktree_path];
  }
}

function stash(r: GitOf<"stash">): string[] {
  switch (r.action) {
    case "push": return ["stash", "push", ...(r.include_untracked ? ["--include-untracked"] : []), ...(r.message ? ["--message", r.message] : [])];
    case "list": return ["stash", "list"];
    case "show": return ["stash", "show", "--patch", stashRef(r.index)];
    default: return ["stash", r.action, stashRef(r.index)];
  }
}

// Never interactive: no --interactive, --exec or strategy options exist, and
// the sandbox sets GIT_EDITOR=true so --continue cannot wait on an editor.
function sequencer(r: GitOf<"rebase" | "merge" | "cherry_pick" | "revert">): string[] {
  const command = r.operation === "cherry_pick" ? "cherry-pick" : r.operation;
  if (r.action !== "start") return [command, `--${r.action}`];
  switch (r.operation) {
    case "rebase": return [command, r.onto!];
    case "merge": return [command, ...({ default: [], ff_only: ["--ff-only"], no_ff: ["--no-ff"] })[r.ff_mode ?? "default"],
      ...(r.message ? ["--message", r.message] : ["--no-edit"]), r.ref!];
    case "revert": return [command, "--no-edit", ...r.commits!];
    case "cherry_pick": return [command, ...r.commits!];
  }
}

function switchArgs(r: GitOf<"switch">, noTrack: string[]): string[] {
  const start = r.start_point ? [r.start_point] : [];
  if (r.detach) return ["switch", "--detach", ...start];
  if (r.force_create) return ["switch", ...noTrack, "--force-create", r.branch!, ...start];
  if (r.create) return ["switch", ...noTrack, "--create", r.branch!, ...start];
  return ["switch", r.branch!];
}

function worktreeAdd(r: GitOf<"worktree_add">, noTrack: string[]): string[] {
  const start = r.start_point ? [r.start_point] : [];
  if (r.detach) return ["worktree", "add", "--detach", r.worktree_path, ...start];
  if (r.create ?? true) return ["worktree", "add", ...noTrack, "-b", r.branch!, r.worktree_path, ...start];
  return ["worktree", "add", "--no-guess-remote", r.worktree_path, r.branch!, ...start];
}

export interface GitContext {
  git: string;
  credentialHelper: string;
  identity?: Identity;
  remoteUrl?: string;
  branch?: string;
}

/** The sandboxed git argv of a request. */
export function gitArgv(r: GitRequest, policy: Policy, ctx: GitContext): string[] {
  const argv = [ctx.git, ...fixedConfig(policy, ctx.credentialHelper)];
  if (r.operation === "clone") return [...argv, "clone", "--no-recurse-submodules", "--origin", "origin", "--", r.url, r.repo_path];
  if (ctx.remoteUrl !== undefined) {
    // Repository config is hidden, so origin's URL and fetch refspec come from here.
    argv.push("-c", `remote.origin.url=${ctx.remoteUrl}`, "-c", `remote.origin.pushurl=${ctx.remoteUrl}`,
      "-c", "remote.origin.fetch=+refs/heads/*:refs/remotes/origin/*");
  }
  return [...argv, "-C", ctx.identity!.worktree, ...subcommand(r, ctx.branch)];
}

/**
 * A broker-owned prerequisite step. With `gitDir` the repository is named
 * explicitly and never discovered from `worktree`, so a .git planted there is not read.
 */
export function auxiliaryArgv(policy: Policy, ctx: GitContext, worktree: string, sub: readonly string[], gitDir?: string): string[] {
  const location = gitDir === undefined ? ["-C", worktree] : [`--git-dir=${gitDir}`, `--work-tree=${worktree}`];
  return [ctx.git, ...fixedConfig(policy, ctx.credentialHelper), ...location, ...sub];
}

// --- the bubblewrap sandbox ----------------------------------------------

export interface Sandbox {
  bwrap: string;
  home: string;
  runtimeDir: string;
  networked: boolean;
  binds: ReadonlyArray<readonly ["--bind" | "--ro-bind", string]>;
  /** The directory the broker created or removes, bound through descriptor 3. */
  target: string | undefined;
  /** The broker's empty file over the repository's local config, when there is one. */
  hideConfig?: readonly [string, string];
  chdir: string;
}

/** The binds of a request on an existing repository: its worktree, then its git directories; all read-only for `readOnly`. */
export function repositoryBinds(operation: string, id: Identity, readOnly = false): Array<["--bind" | "--ro-bind", string]> {
  const metadata = readOnly ? "--ro-bind" : "--bind";
  const binds: Array<["--bind" | "--ro-bind", string]> = [[readOnly || READ_ONLY_WORKTREE.has(operation) ? "--ro-bind" : "--bind", id.worktree], [metadata, id.commonDir]];
  if (!within(id.gitDir, [id.commonDir])) binds.push([metadata, id.gitDir]);
  return binds;
}

/** Directories bwrap must create inside a hidden tmpfs root before it can mount `path`. */
function parentDirs(path: string, roots: readonly string[]): string[] {
  const root = roots.find((r) => within(path, [r]));
  if (root === undefined) return [];
  const parts = relative(root, path).split(sep).filter(Boolean).slice(0, -1);
  return parts.map((_, i) => [root, ...parts.slice(0, i + 1)].join(sep));
}

export function bwrapArgv(s: Sandbox, command: readonly string[]): string[] {
  const hidden = [s.home, "/tmp", s.runtimeDir];
  const dirs = [...new Set([...s.binds.map(([, p]) => p), ...(s.target ? [s.target] : [])].flatMap((p) => parentDirs(p, hidden)))];
  const binds = [...new Map(s.binds.map(([mode, p]) => [`${mode} ${p}`, [mode, p, p]])).values()];
  return [
    s.bwrap, "--die-with-parent", "--new-session", "--unshare-all", ...(s.networked ? ["--share-net"] : []),
    "--ro-bind", "/", "/", "--tmpfs", s.home, "--tmpfs", "/tmp", "--tmpfs", s.runtimeDir, "--proc", "/proc", "--dev", "/dev",
    ...dirs.flatMap((d) => ["--dir", d]),
    ...binds.flat(),
    ...(s.target ? ["--bind-fd", "3", s.target] : []),
    // Repository config can name filter and diff commands and URL rewrites; hidden
    // after the metadata mounts, so no operation can turn into arbitrary execution.
    ...(s.hideConfig ? ["--ro-bind", ...s.hideConfig] : []),
    "--chdir", s.chdir, "--", ...command,
  ];
}

export function sanitizedEnv(path: string, optionalLocks: boolean): Record<string, string> {
  return {
    PATH: path || "/run/current-system/sw/bin:/usr/bin:/bin",
    HOME: "/nonexistent",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_LITERAL_PATHSPECS: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    // A graft file that never exists: no planted info/grafts steers history, and git prints no deprecation hint.
    GIT_GRAFT_FILE: "/nonexistent/git-broker-no-grafts",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/false",
    SSH_ASKPASS: "/bin/false",
    ...(optionalLocks ? {} : { GIT_OPTIONAL_LOCKS: "0" }),
  };
}

export function sandboxEnv(r: GitRequest, path: string, home: string): Record<string, string> {
  const env: Record<string, string> = { ...sanitizedEnv(path, true), HOME: home, GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" };
  // stash takes no caller pathspecs, and --include-untracked relies on git's
  // own ":/" pathspec magic, which literal mode disables.
  if (r.operation === "stash" || (r.operation === "worktree_remove" && r.force)) delete env.GIT_LITERAL_PATHSPECS;
  return env;
}

export function githubEnv(path: string, home: string): Record<string, string> {
  return {
    PATH: path || "/run/current-system/sw/bin:/usr/bin:/bin",
    HOME: home,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    NO_COLOR: "1",
  };
}

// --- dcg ------------------------------------------------------------------

/** The plain git command a request amounts to, as dcg would see it in a shell. */
export function dcgCommand(r: GitRequest): string {
  const at = ["git", "-C", r.repo_path];
  switch (r.operation) {
    case "status": return quote([...at, "status"]);
    case "log": return quote([...at, "log", `--max-count=${r.max_count}`]);
    case "fetch": return quote([...at, "fetch", "origin"]);
    case "push": return quote([...at, "push", "origin"]);
    case "pull": return quote([...at, "pull", "--ff-only", "origin"]);
    case "reset": return quote([...at, "reset", `--${r.mode}`, r.target]);
    case "clone": return quote(["git", "clone", r.url, r.repo_path]);
    case "remote_branch_delete": return quote([...at, "push", "origin", "--delete", r.branch]);
    case "switch": return quote([...at, ...switchArgs(r, [])]);
    case "worktree_add": return quote([...at, ...worktreeAdd(r, [])]);
    default: return quote([...at, ...subcommand(r)]);
  }
}

// dcg blocks these shapes, which the broker makes safe: restore stores a stash
// before discarding, a side restore takes only committed conflict sides, and
// branch --delete refuses unmerged branches (dcg mistakes it for -D).
export function dcgExempt(r: GitRequest): boolean {
  return r.operation === "restore" || (r.operation === "branch" && r.action === "delete");
}

export function githubArgv(gh: string, r: Exclude<GithubRequest, { operation: "watch" }>, repo: string): string[] {
  switch (r.operation) {
    case "update_branch": return [gh, "pr", "update-branch", String(r.number), "-R", repo];
    case "rerun": return [gh, "run", "rerun", String(r.run_id), ...(r.failed_only ? ["--failed"] : []), "-R", repo];
    case "repo_settings": {
      const base = `repos/${repo}`;
      const branch = encodeURIComponent(r.branch ?? "");
      const endpoint = r.kind === "rulesets" ? `${base}/rulesets${r.ruleset_id ? `/${r.ruleset_id}` : ""}`
        : r.kind === "branch_protection" ? `${base}/branches/${branch}/protection` : `${base}/rules/branches/${branch}`;
      return [gh, "api", "--method", "GET", endpoint];
    }
  }
}

// --- the nixos-config push gate ------------------------------------------
// A push of a jonathanmoregard/nixos-config branch needs a "Pre-push
// checklist:" block in its HEAD commit message (or an audited Override:
// line), and its claims are checked against the diff: two PRs once deployed
// broken changes whose smoke test ran against a mutated feature-vm.nix.

/** The gated repository, as githubRepo() names it: lower-cased owner/name, no .git. */
export const NIXOS_REPO = "jonathanmoregard/nixos-config";
const RISKY = /\bmkIf\b|\boptionals\b|\bExecStart|writeShellApplication|writeShellScriptBin|pass_selection_to_program|\bmicrovm\b|\bvirtiofsd\b|networking\.useDHCP|activationScripts?|systemd\.(?:services|timers|user\.services)\.|\bsh\s+-c\s+|\bbash\s+-c\s+/g;
const FEATURE_VM = /^diff --git .*modules\/nixos\/feature-vm\.nix\b/m;
const HEADER = /^Pre-push checklist:\s*$/;
const OVERRIDE = /^Override:\s*\[skip-vm-gate\]\s*\S.+$/m;
// Fields are top-level lines only, so indented sub-bullets inside a value never replace a field.
const FIELD = /^-\s*([^:\n]+?)\s*:\s*(.*)$/;
const REQUIRED = [
  "rebased on origin/main", "local gate", "interactive smoke (nixos-agent-testing)", "advisor review (advice-refine-test-loop)",
  "feature-vm.nix modified", "risky markers in diff", "behavioural evidence",
];

export const NIXOS_HELP = [
  "nixos-config push gate refused this push (remote points at jonathanmoregard/nixos-config).",
  "",
  "HEAD commit message must contain a 'Pre-push checklist:' block.",
  "Template (copy verbatim, then fill values):",
  "",
  "  Pre-push checklist:",
  "  - Type: pure-data           # OR 'risky' for branching/multistep/runtime",
  "  - Rebased on origin/main: yes",
  "  - Local gate: nix build .#checks.x86_64-linux.dellan-vm rc=0",
  "  - Interactive smoke (nixos-agent-testing): <yes — cmd + observed | N/A — reason>",
  "  - Advisor review (advice-refine-test-loop): <yes — rounds + verdict | N/A — reason>",
  "  - feature-vm.nix modified: no    # MUST match actual diff",
  "  - Risky markers in diff: <list, or 'none'>",
  "  - Behavioural evidence: <what you actually exercised — command + observed output>",
  "",
  "For 'Type: pure-data' (package add, version bump, comment), only Type + brief justification are required; " +
  "the diff is verified to have no risky markers.",
  "",
  "Bypass (audited): add 'Override: [skip-vm-gate] <reason>' to the commit message.",
].join("\n");

/** The checklist's fields, lower-cased keys, inline # comments dropped; undefined without a header. */
export function checklist(message: string): Map<string, string> | undefined {
  const lines = message.split("\n");
  const start = lines.findIndex((l) => HEADER.test(l));
  if (start < 0) return undefined;
  const fields = new Map<string, string>();
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const m = FIELD.exec(line);
    if (!m) break;
    fields.set(m[1]!.trim().toLowerCase(), m[2]!.trim().replace(/\s+#.*$/, "").trim());
  }
  return fields;
}

export function hasOverride(message: string): boolean {
  return OVERRIDE.test(message);
}

/**
 * Refuses a checklist the diff contradicts. Returns true when the checklist
 * claims a rebase on origin/main, which the caller then checks.
 */
export function checkChecklist(fields: Map<string, string>, diff: string): boolean {
  const risky = [...new Set(diff.match(RISKY) ?? [])].sort();
  const touchesFeatureVm = FEATURE_VM.test(diff);
  const type = (fields.get("type") ?? "").toLowerCase();
  if (type === "pure-data") {
    const reasons = [
      ...(risky.length ? [`diff contains risky markers: ${risky.slice(0, 8).join(", ")}`] : []),
      ...(touchesFeatureVm ? ["diff touches modules/nixos/feature-vm.nix (always 'Type: risky')"] : []),
    ];
    if (reasons.length) {
      refuse("nixos-pure-data", `nixos push gate: checklist claims 'Type: pure-data' but ${reasons.join("; ")}.\n` +
        "Update the checklist to 'Type: risky' and fill the remaining fields, or remove the runtime/branching change from this PR.");
    }
    return false;
  }
  if (type !== "risky") refuse("nixos-type", `nixos push gate: checklist 'Type:' must be 'pure-data' or 'risky' (got: ${JSON.stringify(type)}).\n\n${NIXOS_HELP}`);
  const missing = REQUIRED.filter((k) => /^$|^<.*>$/.test(fields.get(k) ?? ""));
  if (missing.length) refuse("nixos-fields", `nixos push gate: missing, empty, or template-placeholder checklist fields: ${missing.join(", ")}.\n\n${NIXOS_HELP}`);
  const featureVm = fields.get("feature-vm.nix modified")!.toLowerCase();
  if ((featureVm.startsWith("no") || featureVm === "n" || featureVm === "false") && touchesFeatureVm) {
    refuse("nixos-feature-vm", "nixos push gate: checklist claims 'feature-vm.nix modified: no' but the diff DOES touch " +
      "modules/nixos/feature-vm.nix. This is the tell for hollow smoke evidence (cf. PR #61: shares were stubbed to make boot succeed, " +
      "so the smoke ran against a mutated artefact, not the prod path).\nIf the edit was needed for the smoke test, state 'yes' and " +
      "explain why the prod code path was still exercised; if unrelated, state 'yes (unrelated: <reason>)'.");
  }
  return fields.get("rebased on origin/main")!.toLowerCase().startsWith("yes");
}

