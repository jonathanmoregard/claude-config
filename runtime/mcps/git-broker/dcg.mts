// dcg (destructive-command guard) gives the policy verdict on the command a
// request is equivalent to. Only an explicit allow, with dcg's user config
// proven loaded, clears a request; every other state refuses.
import { accessSync, constants, existsSync } from "node:fs";

import { restoreArgs, sequencerArgs, stashArgs, tagArgs } from "./gitops.mts";
import { BrokerError } from "./policy.mts";
import { capture } from "./process.mts";
import {
  decodeText, isDict, pyErrText, pyExcName, pyHead, pyJsonDumps, pyOr, pyRepr, pyReprStr, pyStr, pyStrip, pyTypeName, RE, shlexJoin,
  splitlines, which,
} from "./py.mts";
import type { GitRequest } from "./requests.mts";

const LEGACY_DCG_PATH = "/home/jonathan/.local/bin/dcg";
export const DCG_PATH = process.env["DCG_PATH"] || which("dcg") || LEGACY_DCG_PATH;
// Python printed these as floats ("5.0s").
const DCG_TIMEOUT_MS = 5000;
const DCG_CONFIG_TIMEOUT_MS = 5000;
const seconds = (ms: number): string => (ms / 1000).toFixed(1);
const { s: S, dot: D } = RE;
const DCG_CONFIG_OUTCOME = new RegExp(
  `^${S}*-${S}*(system|user|automatic project)${S}*:${S}*(${D}*?)${S}*\\[${S}*([^\\];]+?)${S}*;[^\\]]*\\]${S}*(${D}*)$`, "u",
);

/** Render the typed request as the equivalent command dcg judges. */
export function dcgCommandForGitRequest(request: GitRequest): string {
  let argv = ["git", "-C", request.repo_path];
  const paths = request.paths ?? [];
  switch (request.operation) {
    case "status": argv.push("status"); break;
    case "diff":
      argv.push("diff");
      if (request.staged) argv.push("--cached");
      if (paths.length > 0) argv.push("--", ...paths);
      break;
    case "log": argv.push("log", `--max-count=${request.max_count}`); break;
    case "reflog":
      argv.push("reflog", "show", `--max-count=${request.max_count}`);
      if (request.ref) argv.push(request.ref);
      break;
    case "branch":
      if (request.action === "delete") argv.push("branch", "--delete", request.branch ?? "");
      else argv.push("branch", "--move", request.branch ?? "", request.new_branch ?? "");
      break;
    case "add": argv.push("add", ...(request.all ? ["--all"] : ["--", ...paths])); break;
    case "commit":
      argv.push("commit");
      if (request.amend) argv.push("--amend");
      if (request.all) argv.push("--all");
      argv.push("--message", request.message ?? "");
      break;
    case "fetch": argv.push("fetch", "origin"); break;
    case "push": argv.push("push", "origin"); break;
    case "switch":
      argv.push("switch");
      if (request.detach) {
        argv.push("--detach");
        if (request.start_point) argv.push(request.start_point);
      } else if (request.force_create) {
        argv.push("--force-create", request.branch ?? "");
        if (request.start_point) argv.push(request.start_point);
      } else if (request.create) {
        argv.push("--create", request.branch ?? "");
        if (request.start_point) argv.push(request.start_point);
      } else argv.push(request.branch ?? "");
      break;
    case "worktree_add":
      argv.push("worktree", "add");
      if (request.detach) argv.push("--detach", request.worktree_path ?? "");
      else if (request.create) argv.push("-b", request.branch ?? "", request.worktree_path ?? "");
      else argv.push("--no-guess-remote", request.worktree_path ?? "", request.branch ?? "");
      if (request.start_point) argv.push(request.start_point);
      break;
    case "unstage": argv.push("restore", "--staged", "--", ...paths); break;
    case "untrack": argv.push("rm", "--cached", "-r", "--quiet", "--", ...paths); break;
    case "restore": argv.push(...restoreArgs(request)); break;
    case "stash": argv.push(...stashArgs(request)); break;
    case "reset": argv.push("reset", `--${request.mode}`, request.target ?? ""); break;
    case "rebase":
    case "merge":
    case "cherry_pick":
    case "revert":
      argv.push(...sequencerArgs(request));
      break;
    case "tag": argv.push(...tagArgs(request)); break;
    case "clone": argv = ["git", "clone", request.url ?? "", request.repo_path]; break;
    case "pull": argv.push("pull", "--ff-only", "origin"); break;
    case "remote_branch_delete": argv.push("push", "origin", "--delete", request.branch ?? ""); break;
    case "worktree_remove": argv.push("worktree", "remove", request.worktree_path ?? ""); break;
    default: throw new BrokerError(`unsupported Git operation: ${pyReprStr(String(request.operation))}`);
  }
  return shlexJoin(argv);
}

/**
 * dcg blocks or misclassifies these raw command shapes. They are safe by
 * construction: restore stores a stash before discarding; a side restore is
 * restricted to committed conflict sides; branch delete uses Git's safe
 * --delete form, which refuses unmerged branches (dcg mistakes it for -D).
 */
export function isDcgExempt(request: GitRequest): boolean {
  if (request.operation === "restore") return true;
  return request.operation === "branch" && request.action === "delete";
}

export function brokenBoundary(detail: string): string {
  return "BROKEN safety boundary: git-broker could not obtain a trustworthy "
    + `policy verdict, so it refused execution. Fault: ${detail}`;
}

/** A refusal unless dcg's user policy is provably loaded. */
export async function checkDcgConfig(path: string): Promise<string | null> {
  let done;
  try {
    done = await capture([path, "config"], { timeoutMs: DCG_CONFIG_TIMEOUT_MS });
  } catch (exc) {
    return brokenBoundary(`\`dcg config\` could not run: ${pyExcName(exc)}: ${pyErrText(exc)}`);
  }
  if (done.timedOut) return brokenBoundary(`\`dcg config\` did not answer within ${seconds(DCG_CONFIG_TIMEOUT_MS)}s`);
  let stdout: string;
  let stderr: string;
  try {
    stdout = decodeText(done.stdout);
    stderr = decodeText(done.stderr);
  } catch (exc) {
    return brokenBoundary(`\`dcg config\` could not run: UnicodeDecodeError: ${(exc as Error).message}`);
  }
  if (done.rc !== 0) return brokenBoundary(`\`dcg config\` exited ${done.rc}: ${pyHead(pyStrip(stderr), 160)}`);
  const outcomes: [string, string, string, string][] = [];
  for (const line of splitlines(stdout)) {
    const m = DCG_CONFIG_OUTCOME.exec(line);
    if (m) outcomes.push([m[1] ?? "", pyStrip(m[2] ?? ""), pyStrip(m[3] ?? "").toLowerCase(), pyStrip(m[4] ?? "")]);
  }
  if (outcomes.length === 0) {
    return brokenBoundary("`dcg config` did not report config-file outcomes; user policy load state is unknown");
  }
  const invalid = outcomes.find((o) => o[2] === "invalid");
  if (invalid !== undefined) {
    const [scope, configPath, , detail] = invalid;
    return brokenBoundary(`dcg's ${scope} config at ${pyReprStr(configPath)} failed to parse: ${pyHead(detail, 200) || "see `dcg config`"}`);
  }
  const user = outcomes.find((o) => o[0] === "user");
  if (user === undefined) return brokenBoundary("`dcg config` reported no user config outcome");
  const [, configPath, state] = user;
  if (state !== "loaded") return brokenBoundary(`dcg's user config at ${pyReprStr(configPath)} is ${state.toUpperCase()}, not loaded`);
  return null;
}

function executable(path: string): boolean {
  try { accessSync(path, constants.X_OK); return existsSync(path); } catch { return false; }
}

/**
 * Ask dcg whether `command` should be blocked. dcg speaks Claude-Code hook
 * JSON: the tool payload on stdin, a `hookSpecificOutput.permissionDecision`
 * object on stdout (after decorative text when blocking).
 */
export async function checkDeniedByDcg(command: string, dcgPath?: string): Promise<string | null> {
  const path = dcgPath || DCG_PATH;
  if (!executable(path)) return brokenBoundary(`dcg is missing or not executable at ${pyReprStr(path)}`);
  const payload = pyJsonDumps({ tool_name: "Bash", tool_input: { command } });
  let done;
  try {
    done = await capture([path], { input: payload, timeoutMs: DCG_TIMEOUT_MS });
  } catch (exc) {
    return brokenBoundary(`dcg could not run: ${pyExcName(exc)}: ${pyErrText(exc)}`);
  }
  if (done.timedOut) return brokenBoundary(`dcg did not answer within ${seconds(DCG_TIMEOUT_MS)}s`);
  let stdout: string;
  let stderr: string;
  try {
    stdout = decodeText(done.stdout);
    stderr = decodeText(done.stderr);
  } catch (exc) {
    return brokenBoundary(`dcg could not run: UnicodeDecodeError: ${(exc as Error).message}`);
  }
  let deny: string | null = null;
  let ask: string | null = null;
  let sawAllow = false;
  for (const raw of splitlines(stdout)) {
    const line = pyStrip(raw);
    if (!line.startsWith("{")) continue;
    let data: unknown;
    try {
      data = JSON.parse(line);
    } catch {
      return brokenBoundary(`dcg emitted malformed JSON: ${pyReprStr(pyHead(line, 120))}`);
    }
    const hookOut = isDict(data) ? pyOr(data["hookSpecificOutput"], {}) : {};
    if (!isDict(hookOut)) throw new BrokerError(`'${pyTypeName(hookOut)}' object has no attribute 'get'`);
    const decision = hookOut["permissionDecision"];
    if (decision === "deny") {
      const rule = pyOr(hookOut["ruleId"], "unknown");
      const reasonRaw = pyOr(hookOut["permissionDecisionReason"], "");
      if (typeof reasonRaw !== "string") throw new BrokerError(`'${pyTypeName(reasonRaw)}' object has no attribute 'strip'`);
      const reason = pyStrip(reasonRaw);
      deny = `dcg: blocked by rule ${pyStr(rule)}${reason ? `: ${reason}` : ""}`;
    } else if (decision === "ask") {
      ask = brokenBoundary("dcg returned `ask`, meaning it did not clear the command");
    } else if (decision === "allow") {
      sawAllow = true;
    } else {
      return brokenBoundary(`dcg emitted unknown permissionDecision ${pyRepr(decision)}`);
    }
  }
  if (deny !== null) return deny;
  if (ask !== null) return ask;
  if (pyStrip(stdout) && !sawAllow) {
    return brokenBoundary(`dcg output was not a readable decision: ${pyReprStr(pyHead(pyStrip(stdout), 160))}`);
  }
  if (done.rc !== 0) return brokenBoundary(`dcg exited ${done.rc} without a deny: ${pyHead(pyStrip(stderr), 160)}`);
  return checkDcgConfig(path);
}
