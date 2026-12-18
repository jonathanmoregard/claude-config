// The broker's policy file: read fresh on every call, every key required,
// unknown keys refused, paths normalized and resolved once here.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { isAbs, isDict, isInt, normpath, pyErrText, pyExcName, pyLen, pyStrip, realpath } from "./py.mts";

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;
export const OUTPUT_LIMIT_CHARS = 60_000;

export const CONFIG_PATH = fileURLToPath(new URL("./config.json", import.meta.url));
export const EMPTY_GIT_CONFIG = fileURLToPath(new URL("./empty-git-config", import.meta.url));
export const EMPTY_GIT_CONFIG_TEXT =
  "# Intentionally empty. git-broker bind-mounts this regular file over the\n"
  + "# repository-local config inside its Codex Git sandbox.\n";

/** A refusal: the broker's own error, reported to the caller as `ERROR: <message>`. */
export class BrokerError extends Error {
  override name = "RuntimeError";
}

export function loadConfig(path: string = CONFIG_PATH): Record<string, unknown> {
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(path, "utf8"));
  } catch (exc) {
    const type = exc instanceof SyntaxError ? "JSONDecodeError" : pyExcName(exc);
    throw new BrokerError(
      "git-broker policy config is missing, unreadable, or malformed; "
      + `refusing execution: ${type}: ${pyErrText(exc, path)}`,
    );
  }
  if (!isDict(config)) throw new BrokerError("git-broker policy config must be a JSON object; refusing execution");
  const keys = Object.keys(config);
  if (keys.length !== 1 || keys[0] !== "gitBroker") {
    throw new BrokerError("git-broker config must contain exactly one gitBroker policy object");
  }
  return config;
}

const PATH_LISTS = ["repositoryRoots", "metadataRoots", "protectedWorktrees", "worktreeCreationRoots"] as const;
const STRING_LISTS = ["allowedRemoteHosts", "allowedRemoteSchemes"] as const;
const EXECUTABLES = [
  "gitExecutable", "bubblewrapExecutable", "validatorExecutable",
  "credentialHelperExecutable", "githubCliExecutable", "waitForExecutable",
] as const;
const PATHS = ["githubHostTokenDir", "sshKnownHostsFile", "trustedHooksDir", "watchStatusDir"] as const;
const POSITIVE_INTS = ["discoveryTimeoutMs", "maxTimeoutMs", "outputLimitChars"] as const;
const KEYS = new Set<string>([
  "version", ...PATH_LISTS, ...STRING_LISTS, ...EXECUTABLES, ...PATHS, "commitUserName", "commitUserEmail", ...POSITIVE_INTS,
]);

export type ExecutableKey = (typeof EXECUTABLES)[number];

export type GitPolicy = { version: 1; commitUserName: string; commitUserEmail: string }
  & Record<(typeof PATH_LISTS)[number] | (typeof STRING_LISTS)[number], readonly string[]>
  & Record<ExecutableKey | (typeof PATHS)[number], string>
  & Record<(typeof POSITIVE_INTS)[number], number>;

const sorted = (xs: Iterable<string>): string[] => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** Validate and normalize the complete Git-broker policy; a typo or unknown key refuses. */
export function loadGitPolicy(config: unknown): GitPolicy {
  const raw = isDict(config) ? config["gitBroker"] : undefined;
  if (!isDict(raw)) throw new BrokerError("git-broker gitBroker policy is missing or not an object");
  const missing = sorted([...KEYS].filter((k) => !Object.hasOwn(raw, k)));
  if (missing.length > 0) {
    throw new BrokerError(`git-broker gitBroker policy is missing required keys: ${missing.join(", ")}`);
  }
  const unknown = sorted(Object.keys(raw).filter((k) => !KEYS.has(k)));
  if (unknown.length > 0) {
    throw new BrokerError(`git-broker gitBroker policy contains unknown keys: ${unknown.join(", ")}`);
  }
  // Python's `raw["version"] != 1` also accepts True.
  if (raw["version"] !== 1 && raw["version"] !== true) throw new BrokerError("git-broker gitBroker version must be exactly 1");

  const policy: Record<string, unknown> = { ...raw };
  for (const key of PATH_LISTS) {
    const values = raw[key];
    if (!Array.isArray(values) || values.length === 0) {
      throw new BrokerError(`git-broker gitBroker ${key} must be a non-empty list`);
    }
    const normalized: string[] = [];
    for (const value of values) {
      if (typeof value !== "string" || !value || !isAbs(value)) {
        throw new BrokerError(`git-broker gitBroker ${key} entries must be absolute paths`);
      }
      const path = realpath(normpath(value));
      if (normalized.includes(path)) throw new BrokerError(`git-broker gitBroker ${key} contains duplicates`);
      normalized.push(path);
    }
    policy[key] = normalized;
  }
  for (const key of STRING_LISTS) {
    const values = raw[key];
    if (!Array.isArray(values) || values.length === 0 || values.some((v) => typeof v !== "string" || !v)) {
      throw new BrokerError(`git-broker gitBroker ${key} must be a non-empty string list`);
    }
    if (new Set(values).size !== values.length) throw new BrokerError(`git-broker gitBroker ${key} contains duplicates`);
    policy[key] = [...values];
  }
  for (const key of EXECUTABLES) {
    if (typeof raw[key] !== "string" || !raw[key]) {
      throw new BrokerError(`git-broker gitBroker ${key} must be a non-empty string`);
    }
  }
  if (!isAbs(String(raw["waitForExecutable"]))) {
    throw new BrokerError("git-broker gitBroker waitForExecutable must be an absolute path");
  }
  for (const key of PATHS) {
    let value = raw[key];
    // "%t" (systemd's runtime-dir specifier) as the first path component is the
    // caller's own /run/user/<uid>, from getuid(), never from the environment.
    if (typeof value === "string" && (value === "%t" || value.startsWith("%t/"))) {
      value = `/run/user/${process.getuid?.() ?? 0}${value.slice(2)}`;
    }
    if (typeof value !== "string" || !value || !isAbs(value)) {
      throw new BrokerError(`git-broker gitBroker ${key} must be an absolute path`);
    }
    policy[key] = realpath(normpath(value));
  }
  for (const key of ["commitUserName", "commitUserEmail"] as const) {
    const value = raw[key];
    if (typeof value !== "string" || !pyStrip(value) || value.includes("\0") || value.includes("\n") || pyLen(value) > 320) {
      throw new BrokerError(`git-broker gitBroker ${key} must be a bounded string`);
    }
  }
  for (const key of POSITIVE_INTS) {
    const value = raw[key];
    if (!isInt(value) || value <= 0) throw new BrokerError(`git-broker gitBroker ${key} must be a positive integer`);
  }
  if ((raw["maxTimeoutMs"] as number) > MAX_TIMEOUT_MS) {
    throw new BrokerError(`git-broker gitBroker maxTimeoutMs cannot exceed ${MAX_TIMEOUT_MS}`);
  }
  if ((raw["outputLimitChars"] as number) > OUTPUT_LIMIT_CHARS) {
    throw new BrokerError(`git-broker gitBroker outputLimitChars cannot exceed ${OUTPUT_LIMIT_CHARS}`);
  }
  return policy as GitPolicy;
}
