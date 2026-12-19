// node --test tests/ts/git-broker.test.mts
//
// Security contract for the git-broker MCP server. Policies are rooted in
// temporary directories; bubblewrap, dcg, gh and wait-for are the stand-ins in
// git-broker-fixtures/ unless a test says otherwise. The "black box" tests at
// the end run real bubblewrap and skip where it cannot create namespaces.
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { checkDeniedByDcg, dcgCommandForGitRequest, isDcgExempt } from "../../runtime/mcps/git-broker/dcg.mts";
import {
  authorizeGitOperation, branchExists, buildGitArgv, buildGitSandbox, type Completed, type Discovery,
  discoverGitIdentity, githubRepoFromOrigin, type GitIdentity, openBindDir, prepareCloneTarget, prepareWorktreeTarget,
  runGitDiscovery,
} from "../../runtime/mcps/git-broker/gitops.mts";
import { checkNixosPush, NIXOS_GATE_HELP, remoteIsNixosConfig } from "../../runtime/mcps/git-broker/nixos-gate.mts";
import { EMPTY_GIT_CONFIG, type GitPolicy, loadConfig, loadGitPolicy } from "../../runtime/mcps/git-broker/policy.mts";
import { type Env, runArgv, type RunOptions, type RunResult } from "../../runtime/mcps/git-broker/process.mts";
import { shlexJoin } from "../../runtime/mcps/git-broker/py.mts";
import { validateRemoteUrl } from "../../runtime/mcps/git-broker/remote.mts";
import {
  GIT_BASE_FIELDS, GIT_OPERATION_FIELDS, GIT_OPERATIONS, type GitRequest, validateGitRequest, validateGithubRequest,
} from "../../runtime/mcps/git-broker/requests.mts";
import { createServer, SERVER_INFO } from "../../runtime/mcps/git-broker/server.mts";
import { composeOutput, type Deps, toolGit, toolGithub } from "../../runtime/mcps/git-broker/tools.mts";
import { STOPPED_LINE, WatchRegistry } from "../../runtime/mcps/git-broker/watch.mts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const BROKER_DIR = join(ROOT, "runtime", "mcps", "git-broker");
const FIXTURES = fileURLToPath(new URL("./git-broker-fixtures/", import.meta.url));

const SUITE = mkdtempSync(join(realpathSync(tmpdir()), "git-broker-suite-"));
after(() => rmSync(SUITE, { recursive: true, force: true }));
const BIN = join(SUITE, "bin");
const HOOKS = join(SUITE, "hooks");
mkdirSync(BIN);
mkdirSync(HOOKS);
for (const name of ["bwrap", "dcg", "gh", "wait-for"]) copyFileSync(join(FIXTURES, name), join(BIN, name));
copyFileSync(join(FIXTURES, "pre-commit"), join(HOOKS, "pre-commit"));
for (const path of [...readdirSync(BIN).map((n) => join(BIN, n)), join(HOOKS, "pre-commit")]) chmodSync(path, 0o755);
const FAKE_BWRAP = join(BIN, "bwrap");
const FAKE_DCG = join(BIN, "dcg");
const FAKE_GH = join(BIN, "gh");
const UID = process.getuid?.() ?? 0;

// ---- helpers ------------------------------------------------------------------

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Broker Test",
  GIT_AUTHOR_EMAIL: "broker@example.test",
  GIT_COMMITTER_NAME: "Broker Test",
  GIT_COMMITTER_EMAIL: "broker@example.test",
};

function gitRun(cwd: string, ...args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("git", ["-C", cwd, ...args], { env: GIT_ENV, encoding: "utf8" });
  return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

function git(cwd: string, ...args: string[]): string {
  const r = gitRun(cwd, ...args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(SUITE, prefix));
}

function write(path: string, text: string): void {
  writeFileSync(path, text, "utf8");
}

function read(path: string): string {
  return readFileSync(path, "utf8");
}

function initRepo(path: string, files: Record<string, string> = { "tracked.txt": "base\n" }): string {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  for (const [name, text] of Object.entries(files)) write(join(path, name), text);
  if (Object.keys(files).length > 0) {
    git(path, "add", ".");
    git(path, "commit", "-qm", "base");
  }
  return path;
}

type Policy = Record<string, unknown>;

function validPolicy(): Policy {
  return {
    version: 1,
    repositoryRoots: ["/home/jonathan/Repos", "/home/jonathan/worktrees"],
    metadataRoots: ["/home/jonathan/Repos", "/home/jonathan/worktrees", "/home/jonathan/.claude/.git"],
    protectedWorktrees: ["/home/jonathan/Repos/klaffat", "/home/jonathan/.claude"],
    worktreeCreationRoots: ["/home/jonathan/worktrees"],
    allowedRemoteHosts: ["github.com"],
    allowedRemoteSchemes: ["https", "ssh"],
    gitExecutable: "git",
    bubblewrapExecutable: FAKE_BWRAP,
    validatorExecutable: FAKE_DCG,
    credentialHelperExecutable: FAKE_GH,
    githubCliExecutable: FAKE_GH,
    waitForExecutable: "/home/jonathan/.claude/scripts/wait-for",
    watchStatusDir: "%t/git-broker/watch",
    githubHostTokenDir: "/home/jonathan/.cache/gh-tokens/host",
    sshKnownHostsFile: "/home/jonathan/.ssh/known_hosts",
    trustedHooksDir: HOOKS,
    commitUserName: "jonathanmoregard",
    commitUserEmail: "agent@example.invalid",
    discoveryTimeoutMs: 5000,
    maxTimeoutMs: 600000,
    outputLimitChars: 60000,
  };
}

/** validPolicy() with `root` as the only repository, metadata and creation root. */
function policyAt(root: string, extra: Policy = {}): Policy {
  return {
    ...validPolicy(),
    repositoryRoots: [root],
    metadataRoots: [root],
    protectedWorktrees: [join(root, "protected")],
    worktreeCreationRoots: [root],
    watchStatusDir: join(root, "status"),
    ...extra,
  };
}

function load(policy: Policy): GitPolicy {
  return loadGitPolicy({ gitBroker: policy });
}

const DEFAULT = load(validPolicy());

function gitRequest(fields: Record<string, unknown>, policy: GitPolicy = DEFAULT): GitRequest {
  return validateGitRequest({ repo_path: "/home/jonathan/Repos/example", ...fields }, policy);
}

const LINKED: GitIdentity = {
  worktree: "/home/jonathan/worktrees/project-topic",
  gitDir: "/home/jonathan/Repos/project/.git/worktrees/project-topic",
  commonDir: "/home/jonathan/Repos/project/.git",
  linked: true,
};

function containsRun(argv: readonly string[], needle: readonly string[]): boolean {
  for (let i = 0; i + needle.length <= argv.length; i++) {
    if (needle.every((v, k) => argv[i + k] === v)) return true;
  }
  return false;
}

/** The git argv inside a sandbox argv. */
function inner(argv: readonly string[]): string[] {
  return argv.slice(argv.indexOf("--") + 1);
}

/** The subcommand part of a git argv: after `-C <worktree>` or after `--work-tree=...`. */
function subcommand(gitArgv: readonly string[]): string[] {
  const c = gitArgv.indexOf("-C");
  if (c >= 0) return gitArgv.slice(c + 2);
  const wt = gitArgv.findIndex((a) => a.startsWith("--work-tree="));
  return gitArgv.slice(wt + 1);
}

interface Call { argv: string[]; env: Env; timeoutMs: number; opts: RunOptions }

/** A runArgv that records each call and answers from `reply`. */
function recordingRun(calls: Call[], reply: (gitArgv: string[], n: number) => RunResult = () => ({ rc: 0, stdout: "", stderr: "" })) {
  return async (argv: readonly string[], env: Env, timeoutMs: number, opts: RunOptions = {}): Promise<RunResult> => {
    calls.push({ argv: [...argv], env, timeoutMs, opts: { ...opts, passFds: [...(opts.passFds ?? [])] } });
    return reply(inner(argv), calls.length - 1);
  };
}

function deps(policy: Policy | null, over: Partial<Deps> = {}): Deps {
  return {
    loadConfig: () => (policy === null ? {} : { gitBroker: policy }),
    discovery: runGitDiscovery,
    runArgv: (argv, env, timeoutMs, opts) => runArgv(argv, env, timeoutMs, opts),
    checkDcg: async () => null,
    checkNixosPush: async () => null,
    registry: new WatchRegistry(),
    now: Date.now,
    ...over,
  };
}

async function connect(d: Deps): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(d).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

function textOf(result: { content?: unknown }): string {
  const content = result.content as { type: string; text: string }[];
  return content.map((c) => c.text).join("");
}

/** A repository with one commit under a fresh root, and a policy rooted there. */
function repoFixture(extra: Policy = {}): { root: string; repo: string; policy: Policy } {
  const root = tempDir("root-");
  const repo = initRepo(join(root, "repo"));
  return { root, repo, policy: policyAt(root, extra) };
}

// ---- tool surface -------------------------------------------------------------

test("the server exposes exactly the structured git and github tools", async () => {
  assert.equal(SERVER_INFO.name, "git-broker");
  const client = await connect(deps(validPolicy()));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ["git", "github"]);
  const [gitTool, githubTool] = tools as [typeof tools[number], typeof tools[number]];
  const schema = gitTool.inputSchema as unknown as { required: string[]; properties: Record<string, { enum?: string[] }>; additionalProperties: boolean };
  assert.deepEqual(schema.required, ["repo_path", "operation"]);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties["operation"]?.enum, GIT_OPERATIONS);
  const accepted = new Set(Object.values(GIT_OPERATION_FIELDS).flat());
  const base = new Set<string>(GIT_BASE_FIELDS);
  assert.deepEqual(new Set(Object.keys(schema.properties).filter((k) => !base.has(k))), accepted);
  for (const op of GIT_OPERATIONS) assert.ok(gitTool.description?.includes(`- ${op}:`), op);
  assert.ok(!GIT_OPERATIONS.includes("pr_merge" as never));
  assert.ok(!("command" in schema.properties));

  const github = githubTool.inputSchema as unknown as { required: string[]; properties: Record<string, { maximum?: number }>; additionalProperties: boolean };
  assert.deepEqual(github.required, ["repo_path", "operation"]);
  assert.deepEqual(new Set(Object.keys(github.properties)), new Set([
    "repo_path", "operation", "timeout", "kind", "number", "timeout_s", "run_id", "failed_only", "branch", "ruleset_id",
  ]));
  assert.equal(github.additionalProperties, false);
  assert.equal(github.properties["number"]?.maximum, 10 ** 12);
});

test("the input schemas keep the Python server's types, enums and bounds", async () => {
  const client = await connect(deps(validPolicy()));
  const { tools } = await client.listTools();
  const props = (i: number): Record<string, Record<string, unknown>> =>
    (tools[i]?.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties;
  const strip = (p: Record<string, unknown>): Record<string, unknown> => {
    const { description: _d, ...rest } = p;
    return rest;
  };
  const git = props(0);
  for (const name of ["repo_path", "message", "remote", "branch", "start_point", "worktree_path", "action", "new_branch",
    "source", "target", "onto", "ref", "name", "url"]) assert.deepEqual(strip(git[name] ?? {}), { type: "string" }, name);
  for (const name of ["all", "amend", "create", "force_create", "detach", "force", "include_untracked", "staged"]) {
    assert.deepEqual(git[name], { type: "boolean" }, name);
  }
  assert.deepEqual(strip(git["paths"] ?? {}), { type: "array", items: { type: "string" } });
  assert.deepEqual(git["commits"], { type: "array", items: { type: "string" } });
  assert.deepEqual(git["side"], { type: "string", enum: ["ours", "theirs"] });
  assert.deepEqual(git["mode"], { type: "string", enum: ["soft", "mixed"] });
  assert.deepEqual(git["ff_mode"], { type: "string", enum: ["default", "ff_only", "no_ff"] });
  assert.deepEqual(git["max_count"], { type: "integer", minimum: 1, maximum: 200 });
  assert.equal(git["index"]?.["minimum"], 0);
  assert.deepEqual(git["timeout"], { type: "integer", minimum: 1, maximum: 600000, description: "Milliseconds (not seconds); default 120000" });
  const gh = props(1);
  assert.deepEqual(gh["kind"], { type: "string", enum: ["pr", "run", "rulesets", "branch_protection", "branch_rules"] });
  assert.deepEqual(gh["timeout_s"], { type: "integer", minimum: 60, maximum: 21600 });
  assert.deepEqual(gh["run_id"], { type: "integer", minimum: 1, maximum: 10 ** 12 });
  assert.deepEqual(gh["timeout"], { type: "integer", minimum: 1, maximum: 600000 });
  assert.equal(gh["ruleset_id"]?.["minimum"], 1);
});

test("both tools dispatch to their handlers and an unknown tool is refused", async () => {
  const fx = repoFixture();
  const client = await connect(deps(fx.policy));
  const git = await client.callTool({ name: "git", arguments: { repo_path: fx.repo, operation: "status" } });
  assert.match(textOf(git), /--- exit 0 ---/);
  const github = await client.callTool({ name: "github", arguments: { repo_path: fx.repo, operation: "rerun", run_id: 1 } });
  assert.equal(github.isError, true);
  assert.match(textOf(github), /^ERROR: /);
  await assert.rejects(client.callTool({ name: "exec", arguments: { command: "true" } }), /exec/);
});

test("arguments outside the schema never reach a handler", async () => {
  const calls: Call[] = [];
  const client = await connect(deps(validPolicy(), { runArgv: recordingRun(calls) }));
  for (const args of [
    { repo_path: "/home/jonathan/Repos/example", operation: "status", args: ["reset", "--hard"] },
    { repo_path: "/home/jonathan/Repos/example", operation: "status", env: { GIT_DIR: "/tmp/escape" } },
    { repo_path: "/home/jonathan/Repos/example", operation: "reset_hard" },
    { operation: "status" },
  ]) {
    const result = await client.callTool({ name: "git", arguments: args });
    assert.equal(result.isError, true, JSON.stringify(args));
  }
  assert.equal(calls.length, 0);
});

// ---- policy schema ------------------------------------------------------------

test("a missing, partial or unknown-keyed policy is refused", () => {
  assert.throws(() => loadGitPolicy({}), /gitBroker/);
  const partial = validPolicy();
  delete partial["metadataRoots"];
  assert.throws(() => load(partial), /metadataRoots/);
  assert.throws(() => load({ ...validPolicy(), futureUnsafeDefault: true }), /unknown/);
  for (const key of ["repositoryRoots", "metadataRoots", "protectedWorktrees", "worktreeCreationRoots", "allowedRemoteHosts", "allowedRemoteSchemes"]) {
    assert.throws(() => load({ ...validPolicy(), [key]: [] }), new RegExp(key), key);
  }
});

test("the config file must hold exactly one gitBroker object", () => {
  const dir = tempDir("config-");
  const path = join(dir, "config.json");
  assert.throws(() => loadConfig(path), /missing, unreadable, or malformed; refusing execution: FileNotFoundError: \[Errno 2\]/);
  write(path, "{");
  assert.throws(() => loadConfig(path), /JSONDecodeError/);
  write(path, JSON.stringify({ gitBroker: {}, extra: 1 }));
  assert.throws(() => loadConfig(path), /exactly one gitBroker/);
  write(path, "[]");
  assert.throws(() => loadConfig(path), /must be a JSON object/);
});

test("a valid policy is normalized", () => {
  assert.equal(DEFAULT.version, 1);
  assert.deepEqual(DEFAULT.repositoryRoots, ["/home/jonathan/Repos", "/home/jonathan/worktrees"]);
  assert.deepEqual(DEFAULT.allowedRemoteHosts, ["github.com"]);
});

test("%t expands to this uid's runtime dir, and only as a whole first component", () => {
  const loaded = load({ ...validPolicy(), githubHostTokenDir: "%t/gh-host-token" });
  assert.equal(loaded.githubHostTokenDir, `/run/user/${UID}/gh-host-token`);
  assert.equal(loaded.watchStatusDir, `/run/user/${UID}/git-broker/watch`);
  assert.throws(() => load({ ...validPolicy(), githubHostTokenDir: "%tx/gh-host-token" }), /githubHostTokenDir/);
});

test("waitForExecutable must be absolute and limits are bounded", () => {
  assert.throws(() => load({ ...validPolicy(), waitForExecutable: "wait-for" }), /waitForExecutable/);
  assert.throws(() => load({ ...validPolicy(), maxTimeoutMs: 600001 }), /maxTimeoutMs cannot exceed 600000/);
  assert.throws(() => load({ ...validPolicy(), outputLimitChars: 60001 }), /outputLimitChars cannot exceed 60000/);
  assert.throws(() => load({ ...validPolicy(), discoveryTimeoutMs: true }), /discoveryTimeoutMs must be a positive integer/);
  assert.throws(() => load({ ...validPolicy(), version: 2 }), /version must be exactly 1/);
  assert.throws(() => load({ ...validPolicy(), commitUserName: "a\nb" }), /commitUserName must be a bounded string/);
});

test("the shipped policy reaches the claude-config and nixos-config worktree roots", () => {
  const policy = loadGitPolicy(loadConfig());
  assert.ok(policy.repositoryRoots.includes("/home/jonathan/worktrees"));
  assert.ok(policy.worktreeCreationRoots.includes("/home/jonathan/worktrees"));
  assert.ok(policy.worktreeCreationRoots.includes("/home/jonathan/Repos/nixos-config-worktrees"));
});

// ---- git request schema -------------------------------------------------------

test("status has no operation fields", () => {
  assert.equal(gitRequest({ operation: "status" }).operation, "status");
  assert.throws(() => gitRequest({ operation: "status", message: "smuggled" }), /unexpected/);
});

test("add takes paths xor all, and paths cannot escape or carry pathspec magic", () => {
  assert.equal(gitRequest({ operation: "add", all: true }).all, true);
  assert.deepEqual(gitRequest({ operation: "add", paths: ["src/app.py", "deleted.txt"] }).paths, ["src/app.py", "deleted.txt"]);
  for (const fields of [{}, { paths: [] }, { paths: ["x"], all: true }]) {
    assert.throws(() => gitRequest({ operation: "add", ...fields }), /./, JSON.stringify(fields));
  }
  for (const path of ["/etc/passwd", "../sibling", "src/../secret", ".git/config", "src/.git/config", "-A", ":(attr:filter)payload", "bad\0path"]) {
    assert.throws(() => gitRequest({ operation: "add", paths: [path] }), /./, path);
  }
});

test("commit needs a bounded nonempty message and a strict boolean all", () => {
  assert.equal(gitRequest({ operation: "commit", message: "Explain the change" }).message, "Explain the change");
  for (const message of ["", "   ", "bad\0message", "x".repeat(10001)]) {
    assert.throws(() => gitRequest({ operation: "commit", message }), /message/);
  }
  assert.equal(gitRequest({ operation: "commit", message: "m" }).all, false);
  assert.equal(gitRequest({ operation: "commit", message: "m", all: true }).all, true);
  assert.throws(() => gitRequest({ operation: "commit", message: "m", all: "yes" }), /all must be a boolean/);
});

test("remote operations accept only origin", () => {
  assert.equal(gitRequest({ operation: "fetch" }).remote, "origin");
  assert.equal(gitRequest({ operation: "push" }).remote, "origin");
  for (const operation of ["fetch", "push"]) {
    assert.throws(() => gitRequest({ operation, set_upstream: true }), /unexpected.*accepts: remote/);
  }
  for (const remote of ["upstream", "https://github.com/x/y", "-f", "origin\0evil"]) {
    assert.throws(() => gitRequest({ operation: "push", remote }), /origin/, remote);
  }
});

test("switch refuses option-shaped or unsafe branches and modes are exclusive", () => {
  assert.equal(gitRequest({ operation: "switch", branch: "feat/safe", create: true }).branch, "feat/safe");
  for (const branch of ["-", "--detach", "../main", "bad..name", "topic@{1}", "x.lock"]) {
    assert.throws(() => gitRequest({ operation: "switch", branch }), /branch/, branch);
  }
  assert.throws(() => gitRequest({ operation: "switch", branch: "main", start_point: "origin/main" }), /start_point/);
  assert.equal(gitRequest({ operation: "switch", branch: "feat/reset", force_create: true, start_point: "HEAD~1" }).force_create, true);
  assert.equal(gitRequest({ operation: "switch", detach: true, start_point: "HEAD~0" }).detach, true);
  for (const fields of [
    { branch: "x", create: true, force_create: true },
    { detach: true, branch: "x" },
    { detach: true, create: false },
    { detach: true, force_create: false },
    { force_create: "yes", branch: "x" },
  ]) assert.throws(() => gitRequest({ operation: "switch", ...fields }), /./, JSON.stringify(fields));
});

test("worktree_add needs an absolute target below a creation root", () => {
  const request = gitRequest({ operation: "worktree_add", worktree_path: "/home/jonathan/worktrees/example-topic", branch: "feat/topic", start_point: "origin/main" });
  assert.equal(request.worktree_path, "/home/jonathan/worktrees/example-topic");
  for (const target of ["relative/path", "/home/jonathan/Repos/example-topic", "/tmp/example-topic"]) {
    assert.throws(() => gitRequest({ operation: "worktree_add", worktree_path: target, branch: "feat/topic" }), /worktree_path/, target);
  }
  assert.equal(gitRequest({ operation: "worktree_add", worktree_path: "/home/jonathan/worktrees/existing", branch: "feat/existing", create: false }).create, false);
  assert.equal(gitRequest({ operation: "worktree_add", worktree_path: "/home/jonathan/worktrees/detached", detach: true, start_point: "HEAD~0" }).detach, true);
  for (const fields of [
    { branch: "feat/x", create: false, start_point: "HEAD" },
    { detach: true, branch: "feat/x" },
    { detach: true, create: false },
    { detach: "yes" },
  ]) assert.throws(() => gitRequest({ operation: "worktree_add", worktree_path: "/home/jonathan/worktrees/new", ...fields }), /./, JSON.stringify(fields));
});

test("timeout is a strict integer, not coerced", () => {
  assert.equal(gitRequest({ operation: "status", timeout: 1234 }).timeout, 1234);
  assert.equal(gitRequest({ operation: "status" }).timeout, 120000);
  for (const timeout of [true, "1000", 0, 600001]) {
    assert.throws(() => gitRequest({ operation: "status", timeout }), /timeout/, String(timeout));
  }
});

test("unknown operations and raw escape fields are refused", () => {
  for (const request of [
    { repo_path: "/home/jonathan/Repos/example", operation: "rm" },
    { repo_path: "/home/jonathan/Repos/example", operation: "status", args: ["reset", "--hard"] },
    { repo_path: "/home/jonathan/Repos/example", operation: "status", env: { GIT_DIR: "/tmp/escape" } },
    "status",
  ]) assert.throws(() => validateGitRequest(request, DEFAULT), /./, JSON.stringify(request));
});

test("an unexpected field's error names what the operation accepts", () => {
  assert.throws(
    () => gitRequest({ operation: "worktree_add", force: true }),
    { message: "unexpected fields for worktree_add: force; it accepts: branch, create, detach, start_point, worktree_path" },
  );
});

test("revisions allow ancestry but not ranges or options", () => {
  for (const good of ["HEAD~1", "origin/master", "abc1234", "feat/x^2", "HEAD^^"]) {
    assert.equal(gitRequest({ operation: "reset", target: good }).target, good);
  }
  for (const bad of ["-h", "a..b", "HEAD@{1}", "x:y", "a b", "", "--soft", "a//b"]) {
    assert.throws(() => gitRequest({ operation: "reset", target: bad }), /./, bad);
  }
});

test("untrack and restore need safe nonempty paths; restore validates source and side", () => {
  assert.deepEqual(gitRequest({ operation: "untrack", paths: ["a.txt", "dir/b.txt"] }).paths, ["a.txt", "dir/b.txt"]);
  for (const fields of [{}, { paths: [] }, { paths: ["../escape"] }, { paths: [".git/config"] }]) {
    assert.throws(() => gitRequest({ operation: "untrack", ...fields }), /./, JSON.stringify(fields));
  }
  assert.equal(gitRequest({ operation: "restore", paths: ["a.txt"], source: "HEAD~1" }).source, "HEAD~1");
  assert.equal(gitRequest({ operation: "restore", paths: ["a.txt"], side: "ours" }).side, "ours");
  for (const fields of [
    {}, { paths: [] }, { paths: ["../escape"] }, { paths: ["a"], source: "a..b" }, { paths: ["a"], side: "base" },
    { paths: ["a"], source: "HEAD", side: "ours" },
  ]) assert.throws(() => gitRequest({ operation: "restore", ...fields }), /./, JSON.stringify(fields));
});

test("reflog validates its optional ref and bounded count", () => {
  const plain = gitRequest({ operation: "reflog" });
  assert.equal(plain.max_count, 20);
  assert.ok(!("ref" in plain));
  assert.equal(gitRequest({ operation: "reflog", ref: "HEAD~1", max_count: 200 }).ref, "HEAD~1");
  for (const fields of [{ ref: "a..b" }, { max_count: 0 }, { max_count: 201 }, { max_count: true }]) {
    assert.throws(() => gitRequest({ operation: "reflog", ...fields }), /./, JSON.stringify(fields));
  }
});

test("branch actions validate required and conflicting fields", () => {
  assert.equal(gitRequest({ operation: "branch", action: "delete", branch: "feat/old" }).branch, "feat/old");
  assert.equal(gitRequest({ operation: "branch", action: "rename", branch: "feat/old", new_branch: "feat/new" }).new_branch, "feat/new");
  for (const fields of [
    {}, { action: "set_upstream" }, { action: "delete" }, { action: "delete", branch: "main" },
    { action: "delete", branch: "feat/x", new_branch: "feat/y" }, { action: "rename", branch: "master", new_branch: "feat/y" },
    { action: "rename", branch: "feat/x", new_branch: "main" }, { action: "rename", branch: "feat/x" },
    { action: "force-delete", branch: "feat/x" },
  ]) assert.throws(() => gitRequest({ operation: "branch", ...fields }), /./, JSON.stringify(fields));
});

test("reset has no hard mode", () => {
  assert.equal(gitRequest({ operation: "reset", target: "HEAD~1" }).mode, "mixed");
  assert.throws(() => gitRequest({ operation: "reset", mode: "hard", target: "HEAD~1" }), /mode/);
});

test("stash actions take only their fields", () => {
  assert.equal(gitRequest({ operation: "stash" }).action, "push");
  assert.equal(gitRequest({ operation: "stash", action: "pop" }).index, 0);
  assert.equal(gitRequest({ operation: "stash", action: "drop", index: 3 }).index, 3);
  for (const fields of [
    { action: "clear" }, { action: "pop", message: "x" }, { action: "list", index: 1 }, { action: "push", index: 1 },
    { action: "apply", index: -1 }, { action: "apply", index: true },
  ]) assert.throws(() => gitRequest({ operation: "stash", ...fields }), /./, JSON.stringify(fields));
});

test("sequencer starts need a target and control actions take none", () => {
  assert.equal(gitRequest({ operation: "rebase", onto: "origin/master" }).action, "start");
  assert.equal(gitRequest({ operation: "rebase", action: "continue" }).action, "continue");
  assert.deepEqual(gitRequest({ operation: "cherry_pick", commits: ["abc123", "HEAD~2"] }).commits, ["abc123", "HEAD~2"]);
  assert.deepEqual(gitRequest({ operation: "revert", commits: ["HEAD"] }).commits, ["HEAD"]);
  for (const [operation, fields] of [
    ["rebase", {}], ["rebase", { action: "continue", onto: "x" }], ["rebase", { action: "edit-todo" }],
    ["merge", { action: "skip" }], ["merge", { ref: "x", ff_mode: "ff_only", message: "m" }], ["merge", { ref: "x", ff_mode: "squash" }],
    ["cherry_pick", { commits: [] }], ["cherry_pick", { commits: ["-n"] }], ["cherry_pick", { action: "abort", commits: ["x"] }],
    ["revert", { commits: [] }], ["revert", { action: "continue", commits: ["HEAD"] }], ["revert", { action: "edit", commits: ["HEAD"] }],
  ] as const) assert.throws(() => gitRequest({ operation, ...fields }), /./, `${operation} ${JSON.stringify(fields)}`);
});

test("remote_branch_delete refuses default branch names; clone URLs pass the remote policy", () => {
  assert.equal(gitRequest({ operation: "remote_branch_delete", branch: "feat/x" }).branch, "feat/x");
  for (const branch of ["main", "master", "-x", "a..b"]) {
    assert.throws(() => gitRequest({ operation: "remote_branch_delete", branch }), /./, branch);
  }
  const url = "https://github.com/owner/project.git";
  assert.equal(gitRequest({ operation: "clone", url }).url, url);
  for (const bad of ["file:///etc", "https://evil.example/owner/project", "https://token@github.com/owner/project", "ext::sh -c x", "/home/jonathan/Repos/other"]) {
    assert.throws(() => gitRequest({ operation: "clone", url: bad }), /./, bad);
  }
});

test("worktree_remove targets sit below a creation root and force is a strict boolean", () => {
  for (const bad of ["/home/jonathan/worktrees", "/home/jonathan/Repos/x", "relative/x"]) {
    assert.throws(() => gitRequest({ operation: "worktree_remove", worktree_path: bad }), /./, bad);
  }
  const fields = { operation: "worktree_remove", worktree_path: "/home/jonathan/worktrees/other" };
  assert.equal(gitRequest(fields).force, false);
  assert.equal(gitRequest({ ...fields, force: true }).force, true);
  assert.throws(() => gitRequest({ ...fields, force: "yes" }), /force must be a boolean/);
});

test("the nixos-config creation root accepts only paths below it", () => {
  const policy = validPolicy();
  policy["worktreeCreationRoots"] = [...(policy["worktreeCreationRoots"] as string[]), "/home/jonathan/Repos/nixos-config-worktrees"];
  const loaded = load(policy);
  const make = (target: string): GitRequest => validateGitRequest(
    { repo_path: "/home/jonathan/Repos/example", operation: "worktree_add", worktree_path: target, branch: "feat/topic" }, loaded,
  );
  assert.equal(make("/home/jonathan/Repos/nixos-config-worktrees/topic").worktree_path, "/home/jonathan/Repos/nixos-config-worktrees/topic");
  for (const target of ["/home/jonathan/Repos/nixos-config-worktrees", "/home/jonathan/Repos/elsewhere/topic", "/tmp/topic"]) {
    assert.throws(() => make(target), /worktree_path/, target);
  }
});

test("protected primary worktrees allow reads, fetch and worktree management only", () => {
  const protectedIdentity: GitIdentity = {
    worktree: "/home/jonathan/Repos/klaffat", gitDir: "/home/jonathan/Repos/klaffat/.git", commonDir: "/home/jonathan/Repos/klaffat/.git", linked: false,
  };
  for (const op of ["status", "diff", "log", "fetch", "worktree_add", "worktree_remove", "reflog"]) authorizeGitOperation(protectedIdentity, op, DEFAULT);
  for (const op of ["add", "commit", "push", "switch", "stash", "reset", "rebase", "merge", "cherry_pick", "tag", "pull", "remote_branch_delete", "unstage"]) {
    assert.throws(() => authorizeGitOperation(protectedIdentity, op, DEFAULT), /protected primary/, op);
  }
});

// ---- repository identity ------------------------------------------------------

function identityFixture(): { base: string; repos: string; worktrees: string; repo: string; policy: GitPolicy } {
  const base = tempDir("identity-");
  const repos = join(base, "Repos");
  const worktrees = join(base, "worktrees");
  mkdirSync(repos);
  mkdirSync(worktrees);
  const repo = initRepo(join(repos, "project"));
  const policy = load({
    ...validPolicy(),
    repositoryRoots: [repos, worktrees],
    metadataRoots: [repos],
    protectedWorktrees: [join(repos, "protected")],
    worktreeCreationRoots: [worktrees],
  });
  return { base, repos, worktrees, repo, policy };
}

test("discovers a normal repository", async () => {
  const fx = identityFixture();
  const identity = await discoverGitIdentity(fx.repo, fx.policy, runGitDiscovery);
  assert.deepEqual(identity, { worktree: fx.repo, gitDir: join(fx.repo, ".git"), commonDir: join(fx.repo, ".git"), linked: false });
});

test("discovers a linked worktree and its common dir", async () => {
  const fx = identityFixture();
  const linked = join(fx.worktrees, "project-topic");
  git(fx.repo, "worktree", "add", "-qb", "feat/topic", linked);
  const identity = await discoverGitIdentity(linked, fx.policy, runGitDiscovery);
  assert.equal(identity.worktree, linked);
  assert.equal(identity.commonDir, join(fx.repo, ".git"));
  assert.equal(identity.linked, true);
  assert.ok(identity.gitDir.startsWith(`${join(fx.repo, ".git", "worktrees")}/`));
});

test("relative, symlinked and outside repo paths are refused", async () => {
  const fx = identityFixture();
  const alias = join(fx.worktrees, "alias");
  symlinkSync(fx.repo, alias);
  for (const path of ["relative", alias, join(fx.base, "outside")]) {
    await assert.rejects(discoverGitIdentity(path, fx.policy, runGitDiscovery), /./, path);
  }
});

test("git metadata outside the approved roots is refused", async () => {
  const fx = identityFixture();
  const outside = initRepo(join(fx.base, "outside-repo"), {});
  const forged = join(fx.worktrees, "forged");
  mkdirSync(forged);
  write(join(forged, ".git"), `gitdir: ${join(outside, ".git")}\n`);
  await assert.rejects(discoverGitIdentity(forged, fx.policy, runGitDiscovery), /metadata/);
});

test("a primary .git directory symlink is refused", async () => {
  const fx = identityFixture();
  const victim = initRepo(join(fx.repos, "victim"), {});
  const forged = join(fx.worktrees, "forged-primary");
  mkdirSync(forged);
  symlinkSync(join(victim, ".git"), join(forged, ".git"));
  await assert.rejects(discoverGitIdentity(forged, fx.policy, runGitDiscovery), /symlink/);
});

test("a repository root does not authorize external git metadata", async () => {
  const fx = identityFixture();
  const claudeRoot = join(fx.base, ".claude");
  const external = join(fx.base, "plugin-metadata");
  const checkout = join(claudeRoot, "plugins", "example");
  mkdirSync(claudeRoot);
  spawnSync("git", ["init", "-q", "--separate-git-dir", external, checkout], { env: GIT_ENV });
  const policy = load({
    ...validPolicy(),
    repositoryRoots: [claudeRoot],
    metadataRoots: [join(claudeRoot, ".git")],
    protectedWorktrees: [claudeRoot],
    worktreeCreationRoots: [fx.worktrees],
  });
  await assert.rejects(discoverGitIdentity(checkout, policy, runGitDiscovery), /outside approved metadata roots/);
});

// ---- GitHub requests and repository -------------------------------------------

function githubRequest(operation: string, fields: Record<string, unknown> = {}) {
  return validateGithubRequest({ repo_path: "/home/jonathan/Repos/example", operation, ...fields }, DEFAULT);
}

test("each GitHub operation accepts only its declared shape", () => {
  assert.equal(githubRequest("watch", { kind: "pr", number: 1 }).timeout_s, 3600);
  assert.equal(githubRequest("update_branch", { number: 2 }).number, 2);
  assert.equal(githubRequest("rerun", { run_id: 3 }).failed_only, false);
  assert.equal(githubRequest("repo_settings", { kind: "rulesets" }).kind, "rulesets");
  assert.equal(githubRequest("repo_settings", { kind: "rulesets", ruleset_id: 9 }).ruleset_id, 9);
  assert.equal(githubRequest("repo_settings", { kind: "branch_protection", branch: "feat/x" }).branch, "feat/x");
  for (const [operation, fields] of [
    ["watch", {}], ["watch", { kind: "issue", number: 1 }], ["watch", { kind: "pr", number: true }],
    ["watch", { kind: "run", number: 1, timeout_s: 59 }], ["update_branch", {}], ["update_branch", { number: 1, failed_only: true }],
    ["rerun", { run_id: 0 }], ["rerun", { run_id: 1, failed_only: "yes" }], ["repo_settings", { kind: "rulesets", branch: "main" }],
    ["repo_settings", { kind: "rulesets", ruleset_id: 0 }], ["repo_settings", { kind: "branch_rules" }],
    ["repo_settings", { kind: "branch_protection", branch: "../main" }],
    ["repo_settings", { kind: "branch_rules", branch: "main", ruleset_id: 1 }],
  ] as const) assert.throws(() => githubRequest(operation, fields), /./, `${operation} ${JSON.stringify(fields)}`);
});

test("GitHub timeout and base fields are strict", () => {
  assert.throws(() => validateGithubRequest({ operation: "rerun", run_id: 1 }, DEFAULT), /./);
  assert.throws(() => githubRequest("rerun", { run_id: 1, timeout: 0 }), /./);
  assert.throws(() => githubRequest("rerun", { run_id: 1, url: "https://example.test" }), /./);
});

test("watch and update_branch accept real Actions-sized numbers up to 10^12", () => {
  const big = 39_258_364_226;
  assert.equal(githubRequest("watch", { kind: "run", number: big }).number, big);
  assert.equal(githubRequest("update_branch", { number: big }).number, big);
  assert.throws(() => githubRequest("watch", { kind: "run", number: 10 ** 12 + 1 }), /./);
  assert.throws(() => githubRequest("update_branch", { number: 10 ** 12 + 1 }), /./);
});

function githubFixture(origin: string | null = "https://github.com/Owner/Repo.git"): { root: string; repo: string; policy: GitPolicy; identity: Promise<GitIdentity> } {
  const root = tempDir("github-");
  const repo = initRepo(join(root, "Repos", "project"), {});
  if (origin !== null) git(repo, "remote", "add", "origin", origin);
  const policy = load({ ...validPolicy(), repositoryRoots: [join(root, "Repos")], metadataRoots: [join(root, "Repos")], protectedWorktrees: [repo] });
  return { root, repo, policy, identity: discoverGitIdentity(repo, policy, runGitDiscovery) };
}

test("the GitHub repo comes from the validated origin, lowercased", async () => {
  const fx = githubFixture(null);
  const identity = await fx.identity;
  for (const url of ["https://github.com/Owner/Repo.Name.git", "git@github.com:Owner/Repo.Name.git"]) {
    gitRun(fx.repo, "remote", "remove", "origin");
    git(fx.repo, "remote", "add", "origin", url);
    assert.equal(await githubRepoFromOrigin(identity, fx.policy, runGitDiscovery), "owner/repo.name");
  }
});

test("missing, non-GitHub and dot-segment origins are refused", async () => {
  const fx = githubFixture(null);
  const identity = await fx.identity;
  await assert.rejects(githubRepoFromOrigin(identity, fx.policy, runGitDiscovery), /origin/);
  for (const url of ["https://example.com/owner/repo.git", "https://github.com/owner/...git"]) {
    gitRun(fx.repo, "remote", "remove", "origin");
    git(fx.repo, "remote", "add", "origin", url);
    await assert.rejects(githubRepoFromOrigin(identity, fx.policy, runGitDiscovery), /./, url);
  }
});

function githubToolFixture(): { repo: string; policy: Policy } {
  const root = tempDir("ghtool-");
  const repo = initRepo(join(root, "repo"), {});
  git(repo, "remote", "add", "origin", "https://github.com/Owner/Repo.git");
  return { repo, policy: policyAt(root) };
}

test("every non-watch GitHub operation runs one exact gh argv, cleared by dcg, from /", async () => {
  const gh = realpathSync(FAKE_GH);
  for (const [fields, expected] of [
    [{ operation: "update_branch", number: 12 }, ["pr", "update-branch", "12", "-R", "owner/repo"]],
    [{ operation: "rerun", run_id: 34 }, ["run", "rerun", "34", "-R", "owner/repo"]],
    [{ operation: "rerun", run_id: 34, failed_only: true }, ["run", "rerun", "34", "--failed", "-R", "owner/repo"]],
    [{ operation: "repo_settings", kind: "rulesets" }, ["api", "--method", "GET", "repos/owner/repo/rulesets"]],
    [{ operation: "repo_settings", kind: "rulesets", ruleset_id: 7 }, ["api", "--method", "GET", "repos/owner/repo/rulesets/7"]],
    [{ operation: "repo_settings", kind: "branch_protection", branch: "feat/x" }, ["api", "--method", "GET", "repos/owner/repo/branches/feat%2Fx/protection"]],
    [{ operation: "repo_settings", kind: "branch_rules", branch: "feat/x" }, ["api", "--method", "GET", "repos/owner/repo/rules/branches/feat%2Fx"]],
  ] as const) {
    const fx = githubToolFixture();
    const calls: Call[] = [];
    const commands: string[] = [];
    const validators: string[] = [];
    const out = await toolGithub({ repo_path: fx.repo, ...fields }, deps(fx.policy, {
      runArgv: recordingRun(calls, () => ({ rc: 0, stdout: "ok\n", stderr: "" })),
      checkDcg: async (command, validator) => { commands.push(command); validators.push(validator); return null; },
    }));
    assert.match(out.text, /--- exit 0 ---/);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.argv, [gh, ...expected]);
    assert.deepEqual(commands, [shlexJoin([gh, ...expected])]);
    assert.deepEqual(validators, [realpathSync(FAKE_DCG)]);
    assert.equal(calls[0]?.opts.cwd, "/");
    assert.equal(calls[0]?.env["GH_PROMPT_DISABLED"], "1");
  }
});

test("a dcg denial stops the GitHub runner", async () => {
  const fx = githubToolFixture();
  const calls: Call[] = [];
  const out = await toolGithub({ repo_path: fx.repo, operation: "rerun", run_id: 1 }, deps(fx.policy, {
    runArgv: recordingRun(calls),
    checkDcg: async () => "denied",
  }));
  assert.deepEqual(out, { text: "[git-broker] denied", isError: true });
  assert.equal(calls.length, 0);
});

// ---- host watches -------------------------------------------------------------

interface Waiter { line?: string; rc?: number; sleep?: number; release?: string; pidfile?: string }

function makeWaiter(dir: string, w: Waiter): string {
  const path = join(dir, `wait-${readdirSync(dir).filter((n) => /^wait-\d+$/.test(n)).length}`);
  copyFileSync(join(FIXTURES, "wait-for"), path);
  chmodSync(path, 0o755);
  if (w.line !== undefined) write(`${path}.line`, `${w.line}\n`);
  if (w.rc !== undefined) write(`${path}.rc`, String(w.rc));
  if (w.sleep !== undefined) write(`${path}.sleep`, String(w.sleep));
  if (w.release !== undefined) write(`${path}.release`, w.release);
  if (w.pidfile !== undefined) write(`${path}.pidfile`, w.pidfile);
  return path;
}

class WatchFixture {
  readonly root = tempDir("watch-");
  readonly statusRoot = join(this.root, "status");
  readonly repo: string;
  readonly policy: Policy;
  readonly registries: WatchRegistry[] = [];
  readonly registry = this.newRegistry();
  readonly fast = makeWaiter(this.root, { line: `final ghp_${"A".repeat(40)}`, rc: 2 });
  readonly slow = makeWaiter(this.root, { line: "old result", sleep: 30 });

  constructor() {
    this.repo = initRepo(join(this.root, "repo"), {});
    git(this.repo, "remote", "add", "origin", "https://github.com/owner/repo.git");
    this.policy = policyAt(this.root, { waitForExecutable: this.fast, watchStatusDir: this.statusRoot });
  }

  newRegistry(now: () => number = Date.now): WatchRegistry {
    const registry = new WatchRegistry(now);
    this.registries.push(registry);
    return registry;
  }

  async watch(num = 1, opts: { auth?: RunResult; registry?: WatchRegistry; now?: () => number; commands?: string[]; calls?: Call[] } = {}): Promise<string> {
    const result = await toolGithub(
      { repo_path: this.repo, operation: "watch", kind: "pr", number: num, timeout_s: 60 },
      deps(this.policy, {
        registry: opts.registry ?? this.registry,
        runArgv: recordingRun(opts.calls ?? [], () => opts.auth ?? { rc: 0, stdout: "10\n", stderr: "" }),
        checkDcg: async (command) => { opts.commands?.push(command); return null; },
        now: opts.now ?? Date.now,
      }),
    );
    return result.text;
  }

  statusPath(num = 1): string {
    return join(this.statusRoot, "owner", "repo", `pr-${num}.json`);
  }

  raw(num = 1): Record<string, unknown> {
    return JSON.parse(read(this.statusPath(num))) as Record<string, unknown>;
  }

  async done(num = 1): Promise<Record<string, unknown>> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (existsSync(this.statusPath(num))) {
        const data = this.raw(num);
        if (data["state"] === "done") return data;
      }
      await sleep(10);
    }
    throw new Error(`watch did not finish: ${this.statusPath(num)}`);
  }

  async idle(registry: WatchRegistry): Promise<void> {
    const deadline = Date.now() + 5000;
    while (registry.size > 0 && Date.now() < deadline) await sleep(10);
    await registry.settled();
    assert.equal(registry.size, 0, "watch did not finish");
  }

  async close(): Promise<void> {
    for (const registry of this.registries) await registry.shutdown();
  }
}

async function withWatch(fn: (fx: WatchFixture) => Promise<void>): Promise<void> {
  const fx = new WatchFixture();
  try {
    await fn(fx);
  } finally {
    await fx.close();
  }
}

test("a watch writes watching, then a redacted done status", () => withWatch(async (fx) => {
  const output = await fx.watch();
  assert.ok(output.includes(fx.statusPath()), output);
  assert.ok(output.includes("~/.claude/scripts/wait-for pr 1 -R owner/repo"), output);
  assert.equal(output, "Started host watch for pr 1 in owner/repo.\n"
    + `Status file: ${fx.statusPath()}\n`
    + "Next: run ~/.claude/scripts/wait-for pr 1 -R owner/repo with Bash run_in_background; "
    + "without host GitHub auth it waits on this file.\n--- exit 0 ---");
  const data = await fx.done();
  assert.equal(data["exit"], 2);
  assert.match(String(data["line"]), /\[REDACTED:github-token:/);
  assert.ok(!String(data["line"]).includes("ghp_"));
  assert.equal(data["kind"], "pr");
  assert.equal(data["repo"], "owner/repo");
  assert.equal(data["timeout_s"], 60);
  assert.equal(typeof data["finished_at"], "number");
  assert.equal(read(fx.statusPath()).endsWith("\n"), true);
}));

test("status files and their directories are private to the user", () => withWatch(async (fx) => {
  await fx.watch();
  await fx.done();
  const { statSync } = await import("node:fs");
  assert.equal(statSync(fx.statusPath()).mode & 0o777, 0o600);
  assert.equal(statSync(join(fx.statusRoot, "owner", "repo")).mode & 0o777, 0o700);
  assert.equal(statSync(join(fx.statusRoot, "owner", "repo", ".pr-1.json.lock")).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(fx.statusRoot, "owner", "repo")).sort(), [".pr-1.json.lock", "pr-1.json"]);
}));

test("a second watch replaces the first, whose late result cannot overwrite it", () => withWatch(async (fx) => {
  fx.policy["waitForExecutable"] = fx.slow;
  await fx.watch();
  assert.equal(fx.raw()["state"], "watching");
  fx.policy["waitForExecutable"] = fx.fast;
  await fx.watch();
  const data = await fx.done();
  assert.equal(data["exit"], 2);
  assert.ok(!String(data["line"]).includes("old result"));
}));

test("watches started in the same second have distinct identities", () => withWatch(async (fx) => {
  const now = (): number => 1_700_000_000_000;
  const registry = fx.newRegistry(now);
  await fx.watch(1, { registry, now });
  const first = await fx.done();
  await fx.watch(1, { registry, now });
  const second = await fx.done();
  assert.equal(typeof first["watch_id"], "string");
  assert.match(String(first["watch_id"]), /^[0-9a-f]{32}$/);
  assert.notEqual(first["watch_id"], second["watch_id"]);
  assert.equal(first["started_at"], 1_700_000_000);
  assert.equal(first["started_at"], second["started_at"]);
}));

test("the seventeenth live watch is refused", () => withWatch(async (fx) => {
  fx.policy["waitForExecutable"] = fx.slow;
  for (let n = 1; n <= 16; n++) await fx.watch(n);
  await assert.rejects(fx.watch(17), /git-broker allows at most 16 live GitHub watches/);
}));

test("shutdown marks a live watch done with the stop line", () => withWatch(async (fx) => {
  fx.policy["waitForExecutable"] = fx.slow;
  await fx.watch();
  await fx.registry.shutdown();
  await fx.registry.shutdown();
  const data = await fx.done();
  assert.equal(data["exit"], 1);
  assert.equal(data["line"], STOPPED_LINE);
  assert.equal(STOPPED_LINE, "wait-for: host watch stopped because the git broker exited; start a new watch");
}));

test("a symlinked status directory component is refused", () => withWatch(async (fx) => {
  mkdirSync(fx.statusRoot);
  symlinkSync(fx.root, join(fx.statusRoot, "owner"));
  await assert.rejects(fx.watch(), /symlink/);
  assert.equal(fx.registry.size, 0);
}));

test("a failed auth pre-check starts nothing", () => withWatch(async (fx) => {
  await assert.rejects(fx.watch(1, { auth: { rc: 1, stdout: "", stderr: "not logged in" } }),
    { message: "GitHub auth pre-check failed; the gh-token host service may be unavailable" });
  assert.equal(fx.registry.size, 0);
  assert.equal(existsSync(fx.statusPath()), false);
}));

test("dcg and the auth runner see the complete exact watch argv", () => withWatch(async (fx) => {
  fx.policy["waitForExecutable"] = fx.slow;
  const commands: string[] = [];
  const calls: Call[] = [];
  await fx.watch(7, { commands, calls });
  const watch = [realpathSync(fx.slow), "pr", "7", "-R", "owner/repo", "--timeout", "60"];
  const auth = [realpathSync(FAKE_GH), "api", "--method", "GET", "rate_limit", "--jq", ".rate.remaining"];
  assert.deepEqual(commands, [shlexJoin(watch), shlexJoin(auth)]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.argv, auth);
  assert.equal(calls[0]?.opts.cwd, "/");
}));

test("a watcher that cannot start records why and raises", () => withWatch(async (fx) => {
  const registry = fx.newRegistry();
  const status = join(fx.statusRoot, "owner", "repo", "pr-3.json");
  await assert.rejects(
    registry.start(["owner/repo", "pr", 3], [join(fx.root, "missing-wait-for")], {}, fx.statusRoot, status, { state: "watching", watch_id: "x" }),
    { message: "could not start host wait-for watcher" },
  );
  const data = JSON.parse(read(status)) as Record<string, unknown>;
  assert.equal(data["state"], "done");
  assert.equal(data["exit"], 1);
  assert.equal(data["line"], "wait-for: could not start host watch: FileNotFoundError");
}));

async function twoInstanceWatches(fx: WatchFixture): Promise<{ other: WatchRegistry; releaseA: string; releaseB: string }> {
  const other = fx.newRegistry();
  const releaseA = join(fx.root, "release-a");
  const releaseB = join(fx.root, "release-b");
  fx.policy["waitForExecutable"] = makeWaiter(fx.root, { line: "A result", release: releaseA });
  await fx.watch();
  fx.policy["waitForExecutable"] = makeWaiter(fx.root, { line: "B result", release: releaseB });
  await fx.watch(1, { registry: other });
  return { other, releaseA, releaseB };
}

test("an older watch from another broker cannot overwrite a newer one", () => withWatch(async (fx) => {
  const { other, releaseA, releaseB } = await twoInstanceWatches(fx);
  const bId = fx.raw()["watch_id"];
  write(releaseA, "");
  await fx.idle(fx.registry);
  assert.equal(fx.raw()["state"], "watching");
  assert.equal(fx.raw()["watch_id"], bId);
  write(releaseB, "");
  await fx.idle(other);
  const current = fx.raw();
  assert.equal(current["state"], "done");
  assert.equal(current["watch_id"], bId);
  assert.equal(current["line"], "B result");
}));

test("shutdown cannot overwrite a newer watch from another broker", () => withWatch(async (fx) => {
  await twoInstanceWatches(fx);
  const bId = fx.raw()["watch_id"];
  await fx.registry.shutdown();
  assert.equal(fx.raw()["state"], "watching");
  assert.equal(fx.raw()["watch_id"], bId);
}));

// ---- the server process ---------------------------------------------------------

/** A copy of the server dir with its own config.json, as Nix installs it. */
function installServer(policy: Policy | null): string {
  const dir = join(tempDir("install-"), "mcps", "git-broker");
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(BROKER_DIR)) {
    if (name.endsWith(".mts") || name === "empty-git-config" || name === "package.json") copyFileSync(join(BROKER_DIR, name), join(dir, name));
  }
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
  if (policy !== null) write(join(dir, "config.json"), JSON.stringify({ gitBroker: policy }));
  return join(dir, "server.mts");
}

class RawPeer {
  readonly proc: ChildProcess;
  #buffer = "";
  readonly #messages: Record<string, unknown>[] = [];
  readonly exited: Promise<number | null>;

  constructor(server: string) {
    this.proc = spawn(process.execPath, [server], { stdio: ["pipe", "pipe", "pipe"], cwd: "/" });
    this.proc.stdout?.on("data", (d: Buffer) => {
      this.#buffer += d.toString("utf8");
      let nl: number;
      while ((nl = this.#buffer.indexOf("\n")) >= 0) {
        const line = this.#buffer.slice(0, nl);
        this.#buffer = this.#buffer.slice(nl + 1);
        if (line.trim()) this.#messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    this.exited = new Promise((resolve) => this.proc.once("exit", (code, signal) => resolve(code ?? (signal === null ? null : 128 + osConstants.signals[signal]))));
  }

  send(message: Record<string, unknown>): void {
    this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  initialize(): void {
    this.send({ id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
    this.send({ method: "notifications/initialized" });
  }

  async response(id: number, ms = 10_000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const found = this.#messages.find((m) => m["id"] === id);
      if (found) return found;
      await sleep(10);
    }
    throw new Error(`no response for ${id}`);
  }
}

test("over stdio the server lists both tools", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [installServer(null)] });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ["git", "github"]);
  } finally {
    await client.close();
  }
});

test("a call in flight when stdin closes still gets its response", async () => {
  const fx = repoFixture();
  const peer = new RawPeer(installServer(fx.policy));
  peer.initialize();
  await peer.response(0);
  peer.send({ id: 1, method: "tools/call", params: { name: "git", arguments: { repo_path: fx.repo, operation: "status" } } });
  peer.proc.stdin?.end();
  const response = await peer.response(1);
  const result = response["result"] as { content: { text: string }[]; isError?: boolean };
  assert.match(result.content[0]?.text ?? "", /--- exit 0 ---/);
  assert.equal(await peer.exited, 0);
});

test("SIGTERM finalizes a live watch and terminates its watcher", async () => {
  const fx = new WatchFixture();
  const pidFile = join(fx.root, "watcher.pid");
  fx.policy["waitForExecutable"] = makeWaiter(fx.root, { pidfile: pidFile, sleep: 600 });
  const peer = new RawPeer(installServer(fx.policy));
  let watcherPid: number | null = null;
  try {
    peer.initialize();
    await peer.response(0);
    peer.send({ id: 1, method: "tools/call", params: { name: "github", arguments: { repo_path: fx.repo, operation: "watch", kind: "pr", number: 7, timeout_s: 60 } } });
    const response = await peer.response(1);
    assert.ok(!("isError" in (response["result"] as object)), JSON.stringify(response));
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(existsSync(pidFile) && read(pidFile).trim() && existsSync(fx.statusPath(7)))) await sleep(10);
    watcherPid = Number(read(pidFile).trim());
    assert.equal(fx.raw(7)["state"], "watching");
    peer.proc.kill("SIGTERM");
    assert.equal(await peer.exited, 143);
    const status = fx.raw(7);
    assert.equal(status["state"], "done");
    assert.equal(status["exit"], 1);
    assert.equal(status["line"], STOPPED_LINE);
    let alive = true;
    for (const end = Date.now() + 5000; Date.now() < end && alive;) {
      try { process.kill(watcherPid, 0); await sleep(10); } catch { alive = false; }
    }
    assert.equal(alive, false, "watcher survived the broker");
  } finally {
    if (peer.proc.exitCode === null && peer.proc.signalCode === null) peer.proc.kill("SIGKILL");
    if (watcherPid !== null) { try { process.kill(watcherPid, "SIGKILL"); } catch { /* gone */ } }
  }
});

// ---- nixos-config push gate -------------------------------------------------------

function nixosFixture(): { root: string; repo: string } {
  const root = tempDir("nixos-");
  const repo = initRepo(join(root, "repo"), { "payload.txt": "base\n" });
  git(repo, "switch", "-q", "-c", "feat/test");
  git(repo, "remote", "add", "origin", "https://github.com/jonathanmoregard/nixos-config.git");
  return { root, repo };
}

function commitMessage(repo: string, message: string, file = "payload.txt", text = `${message}\n`): void {
  write(join(repo, file), text);
  git(repo, "add", file);
  git(repo, "commit", "-qm", message);
}

test("a push from nixos-config main is refused even with a checklist and override", async () => {
  const fx = nixosFixture();
  git(fx.repo, "switch", "-q", "main");
  git(fx.repo, "commit", "-q", "--allow-empty", "-m", "x\n\nPre-push checklist:\n- Type: pure-data\n\nOverride: [skip-vm-gate] emergency");
  const result = await checkNixosPush(`git -C ${fx.repo} push origin`);
  assert.ok(result !== null);
  assert.match(result, /main/);
  assert.match(result, /pull request/);
});

test("the push gate's diff cannot run a repository-local external diff command", async () => {
  const fx = nixosFixture();
  const marker = join(fx.root, "external-diff-executed");
  git(fx.repo, "config", "diff.external", `sh -c 'printf escaped > ${marker}'`);
  commitMessage(fx.repo, "test\n\nPre-push checklist:\n- Type: pure-data");
  assert.equal(await checkNixosPush(`git -C ${fx.repo} push origin`), null);
  assert.equal(existsSync(marker), false, "repository-local external diff command executed in the push gate");
});

test("the push gate requires a checklist and checks pure-data claims against the diff", async () => {
  const fx = nixosFixture();
  const command = `git -C ${fx.repo} push origin`;
  commitMessage(fx.repo, "no checklist");
  assert.equal(await checkNixosPush(command), NIXOS_GATE_HELP);
  commitMessage(fx.repo, "risky\n\nPre-push checklist:\n- Type: pure-data", "module.nix", "lib.mkIf cfg.enable { }\n");
  const refusal = await checkNixosPush(command);
  assert.match(refusal ?? "", /^nixos push gate: checklist claims 'Type: pure-data' but diff contains risky markers: mkIf\.\n/);
  commitMessage(fx.repo, "typo\n\nPre-push checklist:\n- Type: maybe");
  assert.match(await checkNixosPush(command) ?? "", /must be 'pure-data' or 'risky' \(got: 'maybe'\)/);
  commitMessage(fx.repo, "risky\n\nPre-push checklist:\n- Type: risky\n- Local gate: <cmd>\n");
  assert.match(await checkNixosPush(command) ?? "", /missing, empty, or template-placeholder checklist fields: rebased on origin\/main, local gate,/);
  commitMessage(fx.repo, "bypass\n\nOverride: [skip-vm-gate] reviewed by hand");
  assert.equal(await checkNixosPush(command), null);
  assert.equal(await checkNixosPush(`git -C ${fx.repo} push --dry-run origin`), null);
});

function canary(root: string, name: string): { script: string; ran: () => boolean } {
  const marker = join(root, `${name}-ran`);
  const script = join(root, `${name}.sh`);
  write(script, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  chmodSync(script, 0o755);
  return { script, ran: () => existsSync(marker) };
}

test("the push gate reads HEAD's message without running a repository-local signature program", async () => {
  const fx = nixosFixture();
  const tree = git(fx.repo, "rev-parse", "HEAD^{tree}");
  const signed = join(fx.root, "signed-commit.txt");
  write(signed, `tree ${tree}\nauthor t <t@example.invalid> 1700000000 +0000\ncommitter t <t@example.invalid> 1700000000 +0000\n`
    + "gpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEE\n =AAAA\n -----END PGP SIGNATURE-----\n\nmsg without checklist\n");
  git(fx.repo, "update-ref", "refs/heads/feat/test", git(fx.repo, "hash-object", "-t", "commit", "-w", signed));
  const verifier = canary(fx.root, "signature-program");
  git(fx.repo, "config", "log.showSignature", "true");
  for (const key of ["gpg.program", "gpg.ssh.program", "gpg.x509.program"]) git(fx.repo, "config", key, verifier.script);
  assert.equal(await checkNixosPush(`git -C ${fx.repo} push origin`), NIXOS_GATE_HELP);
  assert.equal(verifier.ran(), false, "repository-local signature program executed in the push gate");
});

test("the push gate reads a checklist that follows a multi-line signature header", async () => {
  const fx = nixosFixture();
  const tree = git(fx.repo, "rev-parse", "HEAD^{tree}");
  const signed = join(fx.root, "signed-commit.txt");
  write(signed, `tree ${tree}\nparent ${git(fx.repo, "rev-parse", "HEAD")}\nauthor t <t@example.invalid> 1700000000 +0000\n`
    + "committer t <t@example.invalid> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n =AAAA\n -----END PGP SIGNATURE-----\n\n"
    + "subject\n\nPre-push checklist:\n- Type: pure-data\n");
  git(fx.repo, "update-ref", "refs/heads/feat/test", git(fx.repo, "hash-object", "-t", "commit", "-w", signed));
  assert.equal(await checkNixosPush(`git -C ${fx.repo} push origin`), null);
});

test("the push gate's diff cannot lazily fetch through a repository-local upload-pack program", async () => {
  const root = tempDir("nixos-partial-");
  const src = initRepo(join(root, "src"), { "payload.txt": "base\n" });
  git(src, "switch", "-q", "-c", "feat/test");
  commitMessage(src, "change\n\nPre-push checklist:\n- Type: pure-data");
  git(src, "config", "uploadpack.allowFilter", "true");
  const repo = join(root, "partial");
  git(root, "clone", "-q", "--filter=blob:none", "--no-checkout", `file://${src}`, repo);
  git(repo, "branch", "-q", "main", "origin/main");
  git(repo, "remote", "add", "nixos", "https://github.com/jonathanmoregard/nixos-config.git");
  const transport = canary(root, "upload-pack");
  git(repo, "config", "remote.origin.uploadpack", transport.script);
  const result = await checkNixosPush(`git -C ${repo} push nixos`);
  assert.equal(transport.ran(), false, "repository-local upload-pack program executed by a lazy fetch in the push gate");
  assert.match(result ?? "", /could not diff/);
});

test("the push gate refuses a pure-data claim it cannot diff against either base", async () => {
  const fx = nixosFixture();
  git(fx.repo, "branch", "-q", "-D", "main");
  commitMessage(fx.repo, "risky\n\nPre-push checklist:\n- Type: pure-data", "module.nix", "lib.mkIf cfg.enable { }\n");
  assert.match(await checkNixosPush(`git -C ${fx.repo} push origin`) ?? "", /^nixos push gate: could not diff/);
});

/** Put a `git` first on PATH that fails every call whose argv contains one of FAILING, then run BODY. */
async function withFailingGit<T>(failing: string[], body: () => Promise<T>): Promise<T> {
  const dir = tempDir("git-shim-");
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const arms = failing.map((f) => `  *" ${f} "*) echo "injected failure: ${f}" >&2; exit 1;;`).join("\n");
  write(join(dir, "git"), `#!/bin/sh\ncase " $* " in\n${arms}\nesac\nexec '${real}' "$@"\n`);
  chmodSync(join(dir, "git"), 0o755);
  const saved = process.env["PATH"];
  process.env["PATH"] = `${dir}:${saved ?? ""}`;
  try { return await body(); } finally { process.env["PATH"] = saved; }
}

test("the push gate refuses when git cannot answer a question its verdict needs", async () => {
  const fx = nixosFixture();
  git(fx.repo, "update-ref", "refs/remotes/origin/main", "main");
  commitMessage(fx.repo, "risky\n\nPre-push checklist:\n- Type: risky\n- Rebased on origin/main: yes\n- Local gate: x rc=0\n"
    + "- Interactive smoke (nixos-agent-testing): yes\n- Advisor review (advice-refine-test-loop): yes\n"
    + "- feature-vm.nix modified: no\n- Risky markers in diff: none\n- Behavioural evidence: ran it");
  const command = `git -C ${fx.repo} push origin`;
  assert.equal(await checkNixosPush(command), null, "control: the fixture passes when git answers");
  for (const failing of [["remote"], ["branch"], ["log", "cat-file"], ["diff"], ["merge-base"], ["rev-parse origin/main"]]) {
    const result = await withFailingGit(failing, () => checkNixosPush(command));
    assert.match(result ?? "", /^nixos push gate: could not /, `git ${failing.join("/")} failing must refuse, got ${String(result)}`);
  }
});

test("nixos-config remote detection ignores owner and repository case", async () => {
  for (const url of ["https://github.com/Jonathanmoregard/nixos-config.git", "git@github.com:JonathanMoregard/NixOS-Config.git"]) {
    assert.equal(remoteIsNixosConfig(url), true, url);
  }
  assert.equal(remoteIsNixosConfig("https://github.com/Jonathanmoregard/nixos-config-extras.git"), false);
  const fx = nixosFixture();
  git(fx.repo, "remote", "set-url", "origin", "https://github.com/Jonathanmoregard/nixos-config.git");
  commitMessage(fx.repo, "no checklist");
  assert.equal(await checkNixosPush(`git -C ${fx.repo} push origin`), NIXOS_GATE_HELP);
});

test("the push gate ignores repositories whose remotes are not nixos-config", async () => {
  const fx = repoFixture();
  git(fx.repo, "remote", "add", "origin", "https://github.com/owner/other.git");
  assert.equal(await checkNixosPush(`git -C ${fx.repo} push origin`), null);
});

test("push runs the nixos gate on the discovered worktree before any network step", async () => {
  const fx = repoFixture({ githubHostTokenDir: tempDir("tokens-") });
  git(fx.repo, "remote", "add", "origin", "https://github.com/owner/repo.git");
  const gated: string[] = [];
  const calls: Call[] = [];
  const out = await toolGit({ repo_path: fx.repo, operation: "push" }, deps(fx.policy, {
    runArgv: recordingRun(calls),
    checkNixosPush: async (command) => { gated.push(command); return "nixos push gate: refused for the test"; },
  }));
  assert.deepEqual(gated, [`git -C ${fx.repo} push origin`]);
  assert.deepEqual(out, { text: "[git-broker] nixos push gate: refused for the test", isError: true });
  assert.equal(calls.length, 0);
});

// ---- output ---------------------------------------------------------------------

test("tool output redacts known tokens and private keys", () => {
  const token = `sk-proj-${"A".repeat(32)}`;
  const begin = "-----BEGIN " + "PRIVATE KEY-----";
  const end = "-----END " + "PRIVATE KEY-----";
  const output = composeOutput(0, `${token}\n${begin}\nsecret\n${end}`, "").text;
  assert.ok(!output.includes(token));
  assert.ok(!output.includes("secret"));
  assert.match(output, /\[REDACTED:openai-project:40chars\]/);
  assert.match(output, /\[REDACTED:private-key:/);
});

test("output is composed as stdout, stderr and exit, truncated before redaction", () => {
  assert.deepEqual(composeOutput(0, "out\n\n", "err\n"), { text: "out\n--- stderr ---\nerr\n--- exit 0 ---", isError: false });
  assert.deepEqual(composeOutput(3, "", ""), { text: "--- exit 3 ---", isError: true });
  const long = composeOutput(0, "x".repeat(70_000), "").text;
  assert.equal(long, `${"x".repeat(60_000)}\n[git-broker] output truncated`);
});

// ---- git argv -------------------------------------------------------------------

function linkedRequest(operation: string, fields: Record<string, unknown> = {}): GitRequest {
  return validateGitRequest({ repo_path: LINKED.worktree, operation, ...fields }, DEFAULT);
}

test("local operation argv is fixed and hook-free", () => {
  const argv = buildGitArgv(linkedRequest("commit", { message: "Safe commit" }), LINKED, DEFAULT);
  assert.ok(argv[0]?.endsWith("/git"));
  for (const value of [`core.hooksPath=${HOOKS}`, "commit.gpgSign=false", "credential.helper=", "protocol.allow=never",
    "protocol.file.allow=never", "fetch.recurseSubmodules=false", "push.recurseSubmodules=no", "core.fsmonitor=false",
    "user.name=jonathanmoregard", "user.email=agent@example.invalid"]) assert.ok(argv.includes(value), value);
  assert.ok(argv.includes(`credential.https://github.com.helper=!${realpathSync(FAKE_GH)} auth git-credential`));
  const ssh = argv.find((v) => v.startsWith("core.sshCommand=")) ?? "";
  assert.ok(ssh.includes(" -F /dev/null "));
  assert.deepEqual(argv.slice(-3), ["commit", "--message", "Safe commit"]);
  assert.ok(!argv.includes("--no-verify"));
});

test("add uses an option terminator", () => {
  assert.deepEqual(buildGitArgv(linkedRequest("add", { paths: ["src/app.py"] }), LINKED, DEFAULT).slice(-3), ["add", "--", "src/app.py"]);
  assert.deepEqual(buildGitArgv(linkedRequest("add", { all: true }), LINKED, DEFAULT).slice(-2), ["add", "--all"]);
});

test("branch creation never configures tracking", () => {
  const sw = buildGitArgv(linkedRequest("switch", { branch: "feat/topic", create: true, start_point: "origin/main" }), LINKED, DEFAULT);
  assert.deepEqual(sw.slice(-5), ["switch", "--no-track", "--create", "feat/topic", "origin/main"]);
  const wt = buildGitArgv(linkedRequest("worktree_add", { worktree_path: "/home/jonathan/worktrees/project-new", branch: "feat/new", start_point: "origin/main" }), LINKED, DEFAULT);
  assert.ok(wt.includes("--no-track"));
});

test("push pins the validated remote and an explicit same-name refspec", () => {
  const argv = buildGitArgv(linkedRequest("push"), LINKED, DEFAULT, { remoteUrl: "git@github.com:owner/project.git", currentBranch: "feat/topic" });
  assert.ok(argv.includes("remote.origin.url=git@github.com:owner/project.git"));
  assert.ok(argv.includes("remote.origin.pushurl=git@github.com:owner/project.git"));
  assert.ok(argv.includes("remote.origin.fetch=+refs/heads/*:refs/remotes/origin/*"));
  assert.deepEqual(argv.slice(-3), ["--porcelain", "origin", "refs/heads/feat/topic:refs/heads/feat/topic"]);
  assert.ok(!argv.includes("--set-upstream"));
});

test("fetch uses the broker-owned remote-tracking refspec", () => {
  const argv = buildGitArgv(linkedRequest("fetch"), LINKED, DEFAULT, { remoteUrl: "https://github.com/owner/project.git" });
  assert.deepEqual(argv.slice(-5), ["fetch", "--prune", "--no-tags", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
});

test("the remote URL validator accepts only pinned GitHub shapes", () => {
  for (const url of ["https://github.com/owner/project.git", "git@github.com:owner/project.git", "ssh://git@github.com/owner/project.git",
    "https://github.com:443/owner/project.git", "ssh://git@github.com:22/owner/project.git"]) {
    assert.equal(validateRemoteUrl(url, DEFAULT), url);
  }
  for (const url of ["http://github.com/owner/project.git", "https://evil.example/owner/project.git", "https://token@github.com/owner/project.git",
    "ssh://root@github.com/owner/project.git", "git@github.com:owner/project.git -oProxyCommand=evil", "file:///tmp/repo", "ext::sh -c evil",
    "https://github.com:8443/owner/project.git", "ssh://git@github.com:2222/owner/project.git", "https://github.com/owner/project.git?x=1", "https://github.com/owner/../project.git"]) {
    assert.throws(() => validateRemoteUrl(url, DEFAULT), /./, url);
  }
});

function subArgv(operation: string, fields: Record<string, unknown> = {}, currentBranch: string | null = null): string[] {
  const request = linkedRequest(operation, fields);
  const argv = buildGitArgv(request, LINKED, DEFAULT, { remoteUrl: "https://github.com/owner/project.git", currentBranch });
  return operation === "clone" ? argv.slice(argv.indexOf("clone")) : argv.slice(argv.indexOf(LINKED.worktree) + 1);
}

test("every local operation renders its exact argv", () => {
  for (const [[operation, fields], expected] of [
    [["commit", { message: "m", amend: true }], ["commit", "--amend", "--message", "m"]],
    [["commit", { message: "tracked", all: true }], ["commit", "--all", "--message", "tracked"]],
    [["unstage", { paths: ["a.txt"] }], ["restore", "--staged", "--", "a.txt"]],
    [["untrack", { paths: ["a.txt", "dir"] }], ["rm", "--cached", "-r", "--quiet", "--", "a.txt", "dir"]],
    [["stash", { include_untracked: true, message: "wip" }], ["stash", "push", "--include-untracked", "--message", "wip"]],
    [["stash", { action: "pop", index: 2 }], ["stash", "pop", "stash@{2}"]],
    [["stash", { action: "list" }], ["stash", "list"]],
    [["stash", { action: "show" }], ["stash", "show", "--patch", "stash@{0}"]],
    [["reset", { mode: "soft", target: "HEAD~1" }], ["reset", "--soft", "HEAD~1", "--"]],
    [["rebase", { onto: "origin/master" }], ["rebase", "origin/master"]],
    [["rebase", { action: "continue" }], ["rebase", "--continue"]],
    [["merge", { ref: "feat/x", ff_mode: "no_ff" }], ["merge", "--no-ff", "--no-edit", "feat/x"]],
    [["merge", { ref: "feat/x", message: "m" }], ["merge", "--message", "m", "feat/x"]],
    [["cherry_pick", { commits: ["abc", "def"] }], ["cherry-pick", "abc", "def"]],
    [["cherry_pick", { action: "abort" }], ["cherry-pick", "--abort"]],
    [["revert", { commits: ["HEAD", "HEAD~2"] }], ["revert", "--no-edit", "HEAD", "HEAD~2"]],
    [["revert", { action: "skip" }], ["revert", "--skip"]],
    [["tag", { name: "v1", target: "HEAD~1", message: "rel" }], ["tag", "--annotate", "--message", "rel", "v1", "HEAD~1"]],
    [["worktree_remove", { worktree_path: "/home/jonathan/worktrees/other" }], ["worktree", "remove", "/home/jonathan/worktrees/other"]],
    [["worktree_remove", { worktree_path: "/home/jonathan/worktrees/other", force: true }], ["worktree", "remove", "/home/jonathan/worktrees/other"]],
    [["remote_branch_delete", { branch: "feat/x" }], ["push", "--porcelain", "origin", ":refs/heads/feat/x"]],
    [["worktree_add", { worktree_path: "/home/jonathan/worktrees/project-existing", branch: "feat/existing", create: false }],
      ["worktree", "add", "--no-guess-remote", "/home/jonathan/worktrees/project-existing", "feat/existing"]],
    [["worktree_add", { worktree_path: "/home/jonathan/worktrees/project-existing", detach: true, start_point: "HEAD~0" }],
      ["worktree", "add", "--detach", "/home/jonathan/worktrees/project-existing", "HEAD~0"]],
    [["switch", { branch: "feat/reset", force_create: true, start_point: "HEAD~1" }], ["switch", "--no-track", "--force-create", "feat/reset", "HEAD~1"]],
    [["switch", { detach: true, start_point: "HEAD~0" }], ["switch", "--detach", "HEAD~0"]],
    [["restore", { paths: ["a.txt"], source: "HEAD~1" }], ["restore", "--source=HEAD~1", "--staged", "--worktree", "--", "a.txt"]],
    [["restore", { paths: ["a.txt"], side: "theirs" }], ["checkout", "--theirs", "--", "a.txt"]],
    [["reflog", {}], ["reflog", "show", "--max-count=20"]],
    [["reflog", { ref: "main", max_count: 3 }], ["reflog", "show", "--max-count=3", "main"]],
    [["branch", { action: "delete", branch: "feat/old" }], ["branch", "--delete", "feat/old"]],
    [["branch", { action: "rename", branch: "feat/old", new_branch: "feat/new" }], ["branch", "--move", "feat/old", "feat/new"]],
    [["status", {}], ["status", "--short", "--branch"]],
    [["log", { max_count: 5 }], ["log", "--oneline", "--decorate=no", "--max-count=5"]],
    [["diff", { staged: true, paths: ["a"] }], ["diff", "--cached", "--", "a"]],
    [["clone", { url: "https://github.com/owner/project.git" }],
      ["clone", "--no-recurse-submodules", "--origin", "origin", "--", "https://github.com/owner/project.git", LINKED.worktree]],
  ] as const) assert.deepEqual(subArgv(operation, fields), expected, `${operation} ${JSON.stringify(fields)}`);
});

test("pull is fast-forward only from the same-named origin branch", () => {
  assert.deepEqual(subArgv("pull", {}, "feat/x"), ["pull", "--ff-only", "--no-rebase", "--no-tags", "--no-recurse-submodules", "origin", "refs/heads/feat/x"]);
  assert.throws(() => subArgv("pull"), /current branch/);
});

test("network operations pin the validated origin URL and refuse without one", () => {
  for (const [operation, fields] of [["pull", {}], ["remote_branch_delete", { branch: "feat/x" }]] as const) {
    const request = linkedRequest(operation, fields);
    assert.ok(buildGitArgv(request, LINKED, DEFAULT, { remoteUrl: "https://github.com/owner/project.git", currentBranch: "feat/x" })
      .includes("remote.origin.url=https://github.com/owner/project.git"));
    assert.throws(() => buildGitArgv(request, LINKED, DEFAULT, { remoteUrl: null, currentBranch: "feat/x" }), /validated remote URL/);
  }
});

test("dcg sees the real git subcommand, rendered as a shell command", () => {
  const wt = gitRequest({ operation: "worktree_add", worktree_path: "/home/jonathan/worktrees/example-topic", branch: "feat/topic" });
  assert.match(dcgCommandForGitRequest(wt), / worktree add /);
  assert.ok(!dcgCommandForGitRequest(wt).includes("worktree_add"));
  const existing = gitRequest({ operation: "worktree_add", worktree_path: "/home/jonathan/worktrees/x", branch: "feat/existing", create: false });
  assert.match(dcgCommandForGitRequest(existing), /worktree add --no-guess-remote/);
  for (const [fields, expected] of [
    [{ operation: "reset", mode: "soft", target: "HEAD~1" }, "reset --soft 'HEAD~1'"],
    [{ operation: "remote_branch_delete", branch: "feat/x" }, "push origin --delete feat/x"],
    [{ operation: "stash", action: "drop", index: 1 }, "stash drop 'stash@{1}'"],
    [{ operation: "commit", message: "m", amend: true }, "commit --amend --message m"],
  ] as const) assert.ok(dcgCommandForGitRequest(gitRequest(fields)).endsWith(expected), expected);
});

test("restore and branch delete are the only dcg exemptions, rendered truthfully", () => {
  const restore = gitRequest({ operation: "restore", paths: ["tracked.txt"] });
  assert.match(dcgCommandForGitRequest(restore), /restore --source=HEAD --staged --worktree -- tracked.txt/);
  assert.equal(isDcgExempt(restore), true);
  const side = gitRequest({ operation: "restore", paths: ["tracked.txt"], side: "theirs" });
  assert.match(dcgCommandForGitRequest(side), /checkout --theirs -- tracked.txt/);
  assert.equal(isDcgExempt(side), true);
  const del = gitRequest({ operation: "branch", action: "delete", branch: "feat/old" });
  assert.ok(dcgCommandForGitRequest(del).endsWith("branch --delete feat/old"));
  assert.equal(isDcgExempt(del), true);
  assert.equal(isDcgExempt(gitRequest({ operation: "branch", action: "rename", branch: "feat/old", new_branch: "feat/new" })), false);
  for (const op of ["status", "commit", "push", "reset"]) {
    const fields = op === "commit" ? { message: "m" } : op === "reset" ? { target: "HEAD" } : {};
    assert.equal(isDcgExempt(gitRequest({ operation: op, ...fields })), false, op);
  }
});

// ---- dcg verdicts -----------------------------------------------------------------

function dcgFixture(reply: string | null, config: string | null = null): string {
  const dir = tempDir("dcg-");
  const path = join(dir, "dcg");
  copyFileSync(FAKE_DCG, path);
  chmodSync(path, 0o755);
  if (reply !== null) write(`${path}.reply`, reply);
  if (config !== null) write(`${path}.config`, config);
  return path;
}

test("dcg allow clears a command only when its user config is loaded", async () => {
  const path = dcgFixture(null);
  assert.equal(await checkDeniedByDcg("git status", path), null);
  assert.deepEqual(JSON.parse(read(`${path}.stdin`)), { tool_name: "Bash", tool_input: { command: "git status" } });
  const notLoaded = dcgFixture(null, "- user: /home/x/.config/dcg/config.toml [missing; no file]\n");
  assert.match(await checkDeniedByDcg("git status", notLoaded) ?? "", /^BROKEN safety boundary: .*user config at '\/home\/x\/\.config\/dcg\/config\.toml' is MISSING, not loaded$/);
  const silent = dcgFixture(null, "nothing here\n");
  assert.match(await checkDeniedByDcg("git status", silent) ?? "", /did not report config-file outcomes/);
});

test("dcg deny, ask, unknown and malformed verdicts all refuse", async () => {
  const deny = dcgFixture('banner text\n{"hookSpecificOutput":{"permissionDecision":"deny","ruleId":"core.git:reset-hard","permissionDecisionReason":" destroys work "}}\n');
  assert.equal(await checkDeniedByDcg("git reset --hard", deny), "dcg: blocked by rule core.git:reset-hard: destroys work");
  const ask = dcgFixture('{"hookSpecificOutput":{"permissionDecision":"ask"}}\n');
  assert.match(await checkDeniedByDcg("x", ask) ?? "", /^BROKEN safety boundary: .*dcg returned `ask`/);
  const unknown = dcgFixture('{"hookSpecificOutput":{"permissionDecision":"maybe"}}\n');
  assert.match(await checkDeniedByDcg("x", unknown) ?? "", /unknown permissionDecision 'maybe'/);
  const malformed = dcgFixture("{not json\n");
  assert.match(await checkDeniedByDcg("x", malformed) ?? "", /malformed JSON/);
  const prose = dcgFixture("just prose\n");
  assert.match(await checkDeniedByDcg("x", prose) ?? "", /not a readable decision/);
  assert.match(await checkDeniedByDcg("x", join(tempDir("nodcg-"), "dcg")) ?? "", /dcg is missing or not executable/);
});

// ---- sandbox argv -----------------------------------------------------------------

test("a local operation hides home, tmp and the runtime dir and unshares the network", () => {
  const request = linkedRequest("status");
  const { argv, env } = buildGitSandbox(request, LINKED, DEFAULT, buildGitArgv(request, LINKED, DEFAULT), { bindFds: [] });
  const home = realpathSync(homedir());
  assert.equal(argv[0], realpathSync(FAKE_BWRAP));
  assert.ok(argv.includes("--unshare-all"));
  assert.ok(!argv.includes("--share-net"));
  for (const run of [["--tmpfs", home], ["--tmpfs", "/tmp"], ["--tmpfs", `/run/user/${UID}`], ["--ro-bind", "/", "/"],
    ["--bind", LINKED.worktree, LINKED.worktree], ["--bind", LINKED.commonDir, LINKED.commonDir],
    ["--ro-bind", EMPTY_GIT_CONFIG, `${LINKED.commonDir}/config`], ["--ro-bind", HOOKS, HOOKS], ["--chdir", LINKED.worktree, "--"]]) {
    assert.ok(containsRun(argv, run), run.join(" "));
  }
  assert.ok(!containsRun(argv, ["--bind", "/home/jonathan/Repos", "/home/jonathan/Repos"]));
  assert.equal(env["HOME"], home);
  for (const [key, value] of [["GIT_CONFIG_SYSTEM", "/dev/null"], ["GIT_CONFIG_GLOBAL", "/dev/null"], ["GIT_ATTR_NOSYSTEM", "1"],
    ["GIT_LITERAL_PATHSPECS", "1"], ["GIT_NO_REPLACE_OBJECTS", "1"], ["GIT_TERMINAL_PROMPT", "0"], ["GIT_EDITOR", "true"]]) {
    assert.equal(env[key as string], value, key);
  }
  assert.ok(!("SSH_AUTH_SOCK" in env));
  assert.ok(!("DBUS_SESSION_BUS_ADDRESS" in env));
});

test("fetch and reflog mount the worktree read-only", () => {
  for (const [op, remoteUrl] of [["fetch", "https://github.com/owner/project.git"], ["reflog", null]] as const) {
    const { argv } = buildGitSandbox(linkedRequest(op), LINKED, DEFAULT, ["git", op], { existingOnly: false, remoteUrl });
    assert.ok(containsRun(argv, ["--ro-bind", LINKED.worktree, LINKED.worktree]), op);
    assert.ok(!containsRun(argv, ["--bind", LINKED.worktree, LINKED.worktree]), op);
  }
});

test("only stash and forced worktree_remove drop literal pathspecs", () => {
  const forced = buildGitSandbox(linkedRequest("worktree_remove", { worktree_path: "/home/jonathan/worktrees/other", force: true }), LINKED, DEFAULT, ["git"], { existingOnly: false });
  assert.ok(!("GIT_LITERAL_PATHSPECS" in forced.env));
  const plain = buildGitSandbox(linkedRequest("worktree_remove", { worktree_path: "/home/jonathan/worktrees/other" }), LINKED, DEFAULT, ["git"], { existingOnly: false });
  assert.equal(plain.env["GIT_LITERAL_PATHSPECS"], "1");
});

test("a missing or nonempty broker-owned git config fails closed", () => {
  const request = linkedRequest("status");
  assert.throws(() => buildGitSandbox(request, LINKED, DEFAULT, ["git"], { emptyGitConfig: "/definitely/missing/empty-git-config", bindFds: [] }),
    /empty Git config is unavailable/);
  const unsafe = join(tempDir("config-"), "config");
  write(unsafe, '[filter "pwn"]\nclean = sh -c true\n');
  assert.throws(() => buildGitSandbox(request, LINKED, DEFAULT, ["git"], { emptyGitConfig: unsafe, bindFds: [] }), /empty Git config is invalid/);
  const link = join(tempDir("config-"), "config");
  symlinkSync(EMPTY_GIT_CONFIG, link);
  assert.throws(() => buildGitSandbox(request, LINKED, DEFAULT, ["git"], { emptyGitConfig: link, bindFds: [] }), /empty Git config is invalid/);
  assert.throws(() => buildGitSandbox(request, LINKED, load({ ...validPolicy(), trustedHooksDir: "/definitely/missing/hooks" }), ["git"], { bindFds: [] }),
    /trusted hooks directory is unavailable/);
});

test("HTTPS network operations mount only the app host token", () => {
  const { argv, env } = buildGitSandbox(linkedRequest("push"), LINKED, DEFAULT, ["git", "push"], { existingOnly: false, remoteUrl: "https://github.com/owner/project.git" });
  assert.ok(argv.includes("--share-net"));
  assert.ok(containsRun(argv, ["--ro-bind", "/home/jonathan/.cache/gh-tokens/host", "/home/jonathan/.cache/gh-tokens/host"]));
  assert.ok(!argv.includes("/home/jonathan/.config/gh"));
  assert.ok(!argv.includes(`/run/user/${UID}/bus`));
  assert.ok(!("SSH_AUTH_SOCK" in env));
  assert.ok(!("DBUS_SESSION_BUS_ADDRESS" in env));
  assert.throws(() => buildGitSandbox(linkedRequest("push"), LINKED, load({ ...validPolicy(), githubHostTokenDir: "/definitely/missing" }), ["git"],
    { remoteUrl: "https://github.com/owner/project.git", bindFds: [] }), /required credential path is unavailable/);
});

test("SSH network operations mount only the agent socket and known_hosts", () => {
  const sock = `/run/user/${UID}/gcr/ssh`;
  const { argv, env } = buildGitSandbox(linkedRequest("push"), LINKED, DEFAULT, ["git", "push"],
    { existingOnly: false, sshAuthSock: sock, remoteUrl: "git@github.com:owner/project.git" });
  assert.ok(containsRun(argv, ["--ro-bind", "/home/jonathan/.ssh/known_hosts", "/home/jonathan/.ssh/known_hosts"]));
  assert.ok(containsRun(argv, ["--ro-bind", sock, sock]));
  assert.equal(env["SSH_AUTH_SOCK"], sock);
  assert.ok(!("DBUS_SESSION_BUS_ADDRESS" in env));
  assert.throws(() => buildGitSandbox(linkedRequest("push"), LINKED, DEFAULT, ["git"],
    { existingOnly: false, sshAuthSock: "/tmp/agent.sock", remoteUrl: "git@github.com:owner/project.git" }), /outside the user runtime dir/);
});

test("local sequencer steps run offline with the editor disabled", () => {
  const { argv, env } = buildGitSandbox(linkedRequest("rebase", { action: "continue" }), LINKED, DEFAULT, ["git"], { existingOnly: false });
  assert.ok(!argv.includes("--share-net"));
  assert.equal(env["GIT_EDITOR"], "true");
  assert.equal(env["GIT_SEQUENCE_EDITOR"], "true");
  assert.ok(containsRun(argv, ["--bind", LINKED.worktree, LINKED.worktree]));
});

test("a clone sandbox binds only the new target writable", () => {
  const target = "/home/jonathan/Repos/new-clone";
  const request = validateGitRequest({ repo_path: target, operation: "clone", url: "https://github.com/owner/project.git" }, DEFAULT);
  const { argv } = buildGitSandbox(request, null, DEFAULT, ["git", "clone"], { existingOnly: false, remoteUrl: "https://github.com/owner/project.git" });
  assert.deepEqual(argv.flatMap((a, i) => (a === "--bind" ? [argv[i + 1]] : [])), [target]);
  assert.ok(argv.includes("--share-net"));
  assert.ok(!argv.some((a) => a.endsWith("/config") && a !== target));
});

test("a clone target must be new and below a repository root", () => {
  for (const target of ["/home/jonathan/Repos", "/home/jonathan/Repos/klaffat", "/tmp/x"]) {
    assert.throws(() => prepareCloneTarget({ operation: "clone", repo_path: target, timeout: 1 }, DEFAULT), /./, target);
  }
});

// ---- worktree removal -------------------------------------------------------------

function worktreeFixture(files: Record<string, string> = { "tracked.txt": "base\n" }): { root: string; repo: string; target: string; policy: Policy } {
  const root = tempDir("wt-");
  const repo = initRepo(join(root, "repo"), files);
  const target = join(root, "target");
  git(repo, "worktree", "add", "-qb", "target", target);
  return { root, repo, target, policy: { ...policyAt(root), protectedWorktrees: [repo] } };
}

async function removeRecording(fx: { repo: string; target: string; policy: Policy }, force: boolean, calls: Call[]) {
  return toolGit({ repo_path: fx.repo, operation: "worktree_remove", worktree_path: fx.target, force },
    deps(fx.policy, { runArgv: recordingRun(calls, () => ({ rc: 0, stdout: "Saved working directory\n", stderr: "" })) }));
}

test("worktree_remove prerequisites name the trusted admin dir, never the target's own discovery", async () => {
  const fx = worktreeFixture();
  const admin = readdirSync(join(fx.repo, ".git", "worktrees"));
  assert.equal(admin.length, 1);
  const adminDir = join(fx.repo, ".git", "worktrees", admin[0] ?? "");
  for (const force of [false, true]) {
    const calls: Call[] = [];
    await removeRecording(fx, force, calls);
    const steps = calls.map((c) => inner(c.argv));
    const prerequisites = steps.slice(0, -1);
    assert.equal(prerequisites.length, force ? 3 : 2);
    for (const argv of prerequisites) {
      assert.ok(argv.includes(`--git-dir=${adminDir}`), argv.join(" "));
      assert.ok(argv.includes(`--work-tree=${fx.target}`));
      assert.ok(!argv.includes("-C"));
    }
    assert.deepEqual(subcommand(prerequisites[0] ?? []), ["status", "--porcelain", "--ignored", "--untracked-files=all", "-z"]);
    assert.deepEqual(subcommand(prerequisites[1] ?? []), ["ls-files", "-v", "-z", "--"]);
    if (force) {
      assert.deepEqual(subcommand(prerequisites[2] ?? []), ["stash", "push", "--include-untracked", "--message", `git-broker worktree_remove backup: ${fx.target}`]);
    }
    assert.deepEqual(subcommand(steps.at(-1) ?? []), ["worktree", "remove", fx.target]);
    // Each step binds the target by a fresh descriptor; all of them pass on.
    calls.forEach((c, i) => {
      assert.equal(c.opts.passFds?.length, i + 1);
      assert.ok(containsRun(c.argv, ["--bind-fd", String(3 + i), fx.target]));
    });
  }
});

test("worktree_remove runs no git step once the target's .git is replaced", async () => {
  const fx = worktreeFixture();
  unlinkSync(join(fx.target, ".git"));
  git(fx.target, "init", "-q");
  for (const force of [false, true]) {
    const calls: Call[] = [];
    await assert.rejects(removeRecording(fx, force, calls), /administrative|\.git/);
    assert.equal(calls.length, 0);
  }
});

test("worktree_remove only removes another linked worktree of this repository", async () => {
  const fx = worktreeFixture();
  const calls: Call[] = [];
  const d = deps(fx.policy, { runArgv: recordingRun(calls) });
  await assert.rejects(toolGit({ repo_path: fx.target, operation: "worktree_remove", worktree_path: fx.target }, d), /different worktree/);
  await assert.rejects(toolGit({ repo_path: fx.repo, operation: "worktree_remove", worktree_path: join(fx.root, "unrelated") }, d), /not a linked worktree/);
  assert.equal(calls.length, 0);
});

function ignoredFixture() {
  return worktreeFixture({ ".gitignore": "*.secret\n", "tracked.txt": "base\n" });
}

async function removeDirect(fx: { repo: string; target: string; policy: Policy }, force: boolean): Promise<string> {
  return (await toolGit({ repo_path: fx.repo, operation: "worktree_remove", worktree_path: fx.target, force }, deps(fx.policy))).text;
}

test("forced worktree_remove refuses an ignored file before stashing a tracked edit", async () => {
  const fx = ignoredFixture();
  write(join(fx.target, "tracked.txt"), "edited\n");
  write(join(fx.target, "data.secret"), "ignored\n");
  const output = await removeDirect(fx, true);
  assert.match(output, /--- exit 1 ---/);
  assert.match(output, /worktree_remove refuses ignored files: 'data.secret'; delete ignored files first/);
  assert.equal(read(join(fx.target, "tracked.txt")), "edited\n");
  assert.ok(existsSync(join(fx.target, "data.secret")));
  assert.equal(git(fx.repo, "stash", "list"), "");
});

test("worktree_remove refuses an ignored file", async () => {
  const fx = ignoredFixture();
  write(join(fx.target, "data.secret"), "ignored\n");
  const output = await removeDirect(fx, false);
  assert.match(output, /--- exit 1 ---/);
  assert.match(output, /data\.secret/);
  assert.match(output, /delete ignored files first/);
  assert.ok(existsSync(join(fx.target, "data.secret")));
});

test("worktree_remove refuses an edit hidden by an index flag", async () => {
  const fx = ignoredFixture();
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    for (const force of [true, false]) {
      git(fx.target, "update-index", flag, "tracked.txt");
      write(join(fx.target, "tracked.txt"), "hidden\n");
      const output = await removeDirect(fx, force);
      assert.match(output, /--- exit 1 ---/, `${flag} ${force}`);
      assert.match(output, /worktree_remove refuses paths marked assume-unchanged or skip-worktree: 'tracked.txt'; clear the index flags first/);
      assert.equal(read(join(fx.target, "tracked.txt")), "hidden\n");
      git(fx.target, "update-index", flag.replace("--", "--no-"), "tracked.txt");
    }
  }
});

// ---- restore ------------------------------------------------------------------------

async function restoreRecording(fields: Record<string, unknown>, reply: (gitArgv: string[], n: number) => RunResult) {
  const fx = repoFixture();
  const calls: Call[] = [];
  const dcg: string[] = [];
  const out = await toolGit({ repo_path: fx.repo, operation: "restore", ...fields }, deps(fx.policy, {
    runArgv: recordingRun(calls, reply),
    checkDcg: async (command) => { dcg.push(command); return null; },
  }));
  return { fx, out, steps: calls.map((c) => subcommand(inner(c.argv))), dcg };
}

const ok = (stdout = ""): RunResult => ({ rc: 0, stdout, stderr: "" });

test("restore side refuses a path without an unmerged index entry", async () => {
  const { out, steps } = await restoreRecording({ paths: ["tracked.txt"], side: "ours" }, () => ok());
  assert.match(out.text, /--- exit 1 ---/);
  assert.match(out.text, /restore side refused paths that are not unmerged: 'tracked.txt'/);
  assert.deepEqual(steps, [["ls-files", "--unmerged", "-z", "--", "tracked.txt"]]);
});

test("restore refuses an untracked target before any backup", async () => {
  const { out, steps } = await restoreRecording({ paths: ["notes.md"], source: "HEAD~1" },
    (argv) => (argv.includes("--others") ? ok("notes.md\0") : ok()));
  assert.match(out.text, /--- exit 1 ---/);
  assert.match(out.text, /restore would overwrite untracked files: 'notes.md'; move or add them first/);
  assert.ok(steps.some((s) => s[0] === "ls-files"));
  assert.ok(!steps.some((s) => s[0] === "stash"));
});

test("restore refuses a skip-worktree path before any backup", async () => {
  const { out, steps } = await restoreRecording({ paths: ["sparse.txt"] }, (argv) => (argv.includes("-v") ? ok("S sparse.txt\0") : ok()));
  assert.match(out.text, /--- exit 1 ---/);
  assert.match(out.text, /sparse\.txt/);
  assert.match(out.text, /assume-unchanged or skip-worktree/);
  assert.ok(steps.some((s) => s.includes("-v")));
  assert.ok(!steps.some((s) => s[0] === "stash"));
});

test("restore refuses an assume-unchanged edit its backup could not see", async () => {
  const fx = repoFixture();
  write(join(fx.repo, "assumed.txt"), "base\n");
  git(fx.repo, "add", ".");
  git(fx.repo, "commit", "-qm", "assumed");
  git(fx.repo, "update-index", "--assume-unchanged", "assumed.txt");
  write(join(fx.repo, "assumed.txt"), "edited\n");
  const out = await toolGit({ repo_path: fx.repo, operation: "restore", paths: ["assumed.txt"] }, deps(fx.policy));
  assert.equal(out.isError, true);
  assert.match(out.text, /restore refuses paths marked assume-unchanged or skip-worktree: 'assumed.txt'/);
  assert.equal(read(join(fx.repo, "assumed.txt")), "edited\n");
});

test("restore stores a backup before discarding, and dcg is not consulted", async () => {
  const commitId = "a".repeat(40);
  const replies = [ok(), ok(), ok(`${commitId}\n`), ok(), ok()];
  const { out, steps, dcg } = await restoreRecording({ paths: ["tracked.txt"] }, (_argv, n) => replies[n] ?? ok());
  assert.deepEqual(dcg, []);
  assert.deepEqual(steps[0], ["ls-files", "-v", "-z", "--", "tracked.txt"]);
  assert.deepEqual(steps[1], ["ls-files", "--others", "-z", "--", "tracked.txt"]);
  assert.deepEqual(steps[2], ["stash", "create"]);
  assert.deepEqual(steps[3], ["stash", "store", "--message", "git-broker restore backup: tracked.txt", commitId]);
  assert.deepEqual(steps[4], ["restore", "--source=HEAD", "--staged", "--worktree", "--", "tracked.txt"]);
  assert.match(out.text, /\[git-broker\] restore backup: stash@\{0\} \(a{40}\)/);
});

test("restore refuses an invalid stash id and a failed backup store", async () => {
  const bad = await restoreRecording({ paths: ["tracked.txt"] }, (argv) => (argv.includes("create") ? ok("not-a-commit\n") : ok()));
  assert.match(bad.out.text, /git stash create returned an invalid commit id; restore not run/);
  assert.ok(!bad.steps.some((s) => s[0] === "restore"));
  const failed = await restoreRecording({ paths: ["tracked.txt"] },
    (argv) => (argv.includes("create") ? ok(`${"b".repeat(40)}\n`) : argv.includes("store") ? { rc: 1, stdout: "", stderr: "locked" } : ok()));
  assert.match(failed.out.text, /locked\nrestore not run because storing its backup failed/);
  assert.ok(!failed.steps.some((s) => s[0] === "restore"));
});

// ---- tool execution -----------------------------------------------------------------

test("the git tool validates every boundary before running once", async () => {
  const fx = repoFixture();
  const calls: Call[] = [];
  const dcg: string[] = [];
  const discovered: string[][] = [];
  const out = await toolGit({ repo_path: fx.repo, operation: "commit", message: "Safe commit" }, deps(fx.policy, {
    runArgv: recordingRun(calls, () => ok("done\n")),
    checkDcg: async (command) => { dcg.push(command); return null; },
    discovery: async (argv, policy) => { discovered.push([...argv]); return runGitDiscovery(argv, policy); },
  }));
  assert.equal(out.text, "done\n--- exit 0 ---");
  assert.equal(dcg.length, 1);
  assert.match(dcg[0] ?? "", /commit --message 'Safe commit'$/);
  assert.ok(discovered.length >= 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.argv[0], realpathSync(FAKE_BWRAP));
  assert.equal(calls[0]?.timeoutMs, 120000);
  assert.deepEqual(calls[0]?.opts.passFds, []);
});

test("a missing policy refuses before discovery or spawn", async () => {
  const calls: Call[] = [];
  let discovered = 0;
  await assert.rejects(toolGit({ repo_path: "/home/jonathan/Repos/example", operation: "status" }, deps(null, {
    runArgv: recordingRun(calls),
    discovery: async () => { discovered++; return { returncode: 0, stdout: "", stderr: "" }; },
  })), /gitBroker/);
  assert.equal(discovered, 0);
  assert.equal(calls.length, 0);
});

test("a validator refusal prevents the sandbox and the spawn", async () => {
  const fx = repoFixture();
  const calls: Call[] = [];
  let discovered = 0;
  const out = await toolGit({ repo_path: fx.repo, operation: "status" }, deps(fx.policy, {
    runArgv: recordingRun(calls),
    checkDcg: async () => "BROKEN safety boundary: validator unavailable",
    discovery: async (argv, policy) => { discovered++; return runGitDiscovery(argv, policy); },
  }));
  assert.deepEqual(out, { text: "[git-broker] BROKEN safety boundary: validator unavailable", isError: true });
  assert.equal(calls.length, 0);
  assert.equal(discovered, 0);
});

test("branch reconciliation fails closed on probe errors", async () => {
  const broken: Discovery = async (): Promise<Completed> => ({ returncode: 2, stdout: "", stderr: "probe failed" });
  await assert.rejects(branchExists(LINKED, "feat/x", DEFAULT, broken), /could not determine branch ref state: probe failed/);
});

async function dispatchPush(reply: RunResult, discovered: string[][] = [], calls: Call[] = []) {
  const fx = repoFixture({ githubHostTokenDir: tempDir("tokens-") });
  git(fx.repo, "remote", "add", "origin", "https://github.com/owner/repo.git");
  const client = await connect(deps(fx.policy, {
    runArgv: recordingRun(calls, () => reply),
    discovery: async (argv, policy) => { discovered.push([...argv].slice(argv.indexOf("-C") + 2)); assert.equal(calls.length, 0, "host git after the push"); return runGitDiscovery(argv, policy); },
  }));
  return client.callTool({ name: "git", arguments: { repo_path: fx.repo, operation: "push" } });
}

test("a nonzero git exit is an MCP error and a zero exit is not", async () => {
  const failed = await dispatchPush({ rc: 1, stdout: "", stderr: "! [rejected] main (non-fast-forward)" });
  assert.equal(failed.isError, true);
  assert.match(textOf(failed), /non-fast-forward/);
  const done = await dispatchPush(ok("Done\n"));
  assert.equal(done.isError, undefined);
  assert.equal(textOf(done), "Done\n--- exit 0 ---");
});

test("push runs only read-only host git, all of it before the sandboxed push", async () => {
  const discovered: string[][] = [];
  const calls: Call[] = [];
  const done = await dispatchPush(ok("Done\n"), discovered, calls);
  assert.equal(done.isError, undefined, textOf(done));
  assert.equal(calls.length, 1);
  const pushArgv = inner(calls[0]?.argv ?? []);
  assert.deepEqual(subcommand(pushArgv), ["push", "--porcelain", "origin", "refs/heads/main:refs/heads/main"]);
  assert.ok(pushArgv.includes("remote.origin.url=https://github.com/owner/repo.git"));
  const readOnly = new Set(["rev-parse", "remote", "symbolic-ref", "worktree", "show-ref"]);
  for (const step of discovered) assert.ok(readOnly.has(step[0] ?? ""), step.join(" "));
  assert.ok(discovered.some((s) => s.join(" ") === "remote get-url --push --all origin"));
});

test("a repository-local URL rewrite to a file remote is refused", async () => {
  const fx = repoFixture();
  git(fx.repo, "remote", "add", "origin", "https://github.com/owner/project.git");
  git(fx.repo, "config", "url.file:///tmp/untrusted.git.insteadOf", "https://github.com/owner/project.git");
  const calls: Call[] = [];
  await assert.rejects(toolGit({ repo_path: fx.repo, operation: "fetch" }, deps(fx.policy, { runArgv: recordingRun(calls) })),
    /remote scheme is not allowed: file/);
  assert.equal(calls.length, 0);
});

test("a timeout warns that mutations are not rolled back", async () => {
  const done = await runArgv(["sleep", "5"], { PATH: process.env["PATH"] ?? "/bin" }, 50);
  assert.equal(done.rc, 124);
  assert.match(done.stderr, /Git operation exceeded timeout of 50 ms\. Timeout or cancellation is not rollback/);
});

test("cancellation signals the process group, falling back to the child", async () => {
  const env = { PATH: process.env["PATH"] ?? "/bin" };
  const groups: number[] = [];
  const denied = (pgid: number): void => {
    groups.push(pgid);
    throw Object.assign(new Error("denied"), { code: "EPERM" });
  };
  const pre = new AbortController();
  pre.abort("cancelled");
  const early = await runArgv(["sleep", "5"], env, 5000, { signal: pre.signal }, denied);
  assert.equal(early.rc, -15);
  assert.equal(groups.length, 1);
  const later = new AbortController();
  setTimeout(() => later.abort("cancelled"), 100);
  const late = await runArgv(["sleep", "5"], env, 5000, { signal: later.signal }, denied);
  assert.equal(late.rc, -15);
  assert.equal(groups.length, 2);
  const group = new AbortController();
  setTimeout(() => group.abort("cancelled"), 100);
  assert.equal((await runArgv(["sleep", "5"], env, 5000, { signal: group.signal })).rc, -15);
});

test("an MCP cancellation reaches Git; a client hang-up does not", async () => {
  const fx = repoFixture();
  const seen: AbortSignal[] = [];
  const hold = async (_a: readonly string[], _e: Env, _t: number, opts: RunOptions = {}): Promise<RunResult> => {
    if (opts.signal) seen.push(opts.signal);
    await sleep(400);
    return ok();
  };
  const client = await connect(deps(fx.policy, { runArgv: hold }));
  const controller = new AbortController();
  const cancelled = client.callTool({ name: "git", arguments: { repo_path: fx.repo, operation: "status" } }, { signal: controller.signal });
  while (seen.length < 1) await sleep(10);
  controller.abort("stop");
  await assert.rejects(cancelled);
  await sleep(50);
  assert.equal(seen[0]?.aborted, true);

  const other = await connect(deps(fx.policy, { runArgv: hold }));
  void other.callTool({ name: "git", arguments: { repo_path: fx.repo, operation: "status" } }).catch(() => {});
  while (seen.length < 2) await sleep(10);
  await other.close();
  await sleep(100);
  assert.equal(seen[1]?.aborted, false);
});

test("an unsafe worktree target whose cleanup fails is reported, not swallowed", () => {
  const root = tempDir("target-");
  const target = join(root, "target");
  const policy = load(policyAt(root));
  const request = validateGitRequest({ repo_path: join(root, "repo"), operation: "worktree_add", worktree_path: target, branch: "feat/x" }, policy);
  assert.throws(() => prepareWorktreeTarget(request, policy, {
    mkdir: (p) => mkdirSync(p),
    rmdir: () => { throw new Error("busy"); },
    realpathStrict: (p) => (p === target ? join(root, "other") : realpathSync(p)),
  }), /could not remove unsafe worktree target/);
});

// ---- clone and target containment -----------------------------------------------------

test("clone reaches the sandbox with the validated URL and a descriptor-bound target", async () => {
  const root = tempDir("clone-");
  const target = join(root, "clone");
  let seen: { argv: string[]; fds: readonly number[]; fdPath: string } | null = null;
  const out = await toolGit({ repo_path: target, operation: "clone", url: "https://github.com/owner/project.git" }, deps(policyAt(root), {
    runArgv: async (argv, _env, _t, opts = {}) => {
      const fds = opts.passFds ?? [];
      seen = { argv: [...argv], fds, fdPath: readlinkSync(`/proc/self/fd/${fds[0]}`) };
      return ok();
    },
  }));
  assert.match(out.text, /--- exit 0 ---/);
  const s = seen as unknown as { argv: string[]; fds: readonly number[]; fdPath: string };
  assert.ok(s.argv.includes("--share-net"));
  assert.deepEqual(s.argv.slice(-2), ["https://github.com/owner/project.git", target]);
  assert.ok(!s.argv.includes("--bind"));
  const at = s.argv.indexOf("--bind-fd");
  assert.deepEqual(s.argv.slice(at, at + 3), ["--bind-fd", "3", target]);
  assert.equal(s.fds.length, 1);
  assert.equal(s.fdPath, target);
  assert.ok(existsSync(target));
});

test("a failed clone removes its still-empty target", async () => {
  const root = tempDir("clone-");
  const target = join(root, "clone");
  const out = await toolGit({ repo_path: target, operation: "clone", url: "https://github.com/owner/project.git" },
    deps(policyAt(root), { runArgv: async () => ({ rc: 128, stdout: "", stderr: "fatal" }) }));
  assert.equal(out.isError, true);
  assert.equal(existsSync(target), false);
});

test("targets inside git metadata or another checkout are refused", () => {
  const root = tempDir("contain-");
  const policy = load(policyAt(root, { protectedWorktrees: ["/home/jonathan/Repos/klaffat", join(root, "protected")] }));
  initRepo(join(root, "repo"), {});
  for (const target of [join(root, "repo", "nested"), join(root, "repo", ".git", "worktrees", "evil"), "/home/jonathan/Repos/klaffat/sub"]) {
    const request = { operation: "worktree_add", worktree_path: target, repo_path: root, timeout: 1 } as GitRequest;
    assert.throws(() => prepareWorktreeTarget(request, policy), /./, target);
    assert.equal(existsSync(target) && target.includes("/.git/worktrees/"), false);
  }
});

test("a bind descriptor refuses a symlink-swapped target", (t) => {
  const root = tempDir("bind-");
  const real = join(root, "real");
  mkdirSync(real);
  const fd = openBindDir(real);
  t.after(() => closeSync(fd));
  assert.equal(readlinkSync(`/proc/self/fd/${fd}`), real);
  symlinkSync(homedir(), join(root, "swapped"));
  assert.throws(() => openBindDir(join(root, "swapped")), /could not open sandbox target/);
  symlinkSync(root, join(root, "dir-link"));
  assert.throws(() => openBindDir(join(root, "dir-link", "real")), /resolved to/);
});

// ---- black box: real bubblewrap ---------------------------------------------------------

const REAL_BWRAP = ((): string | null => {
  const found = spawnSync("sh", ["-c", "command -v bwrap"], { encoding: "utf8" }).stdout.trim();
  if (!found) return null;
  const probe = spawnSync(found, ["--die-with-parent", "--new-session", "--unshare-all", "--ro-bind", "/", "/",
    "--tmpfs", `/run/user/${UID}`, "--tmpfs", "/tmp", "--proc", "/proc", "--dev", "/dev", "true"]);
  return probe.status === 0 ? found : null;
})();
const BLACK_BOX = REAL_BWRAP === null ? "bubblewrap cannot create namespaces here" : false;

class BlackBox {
  readonly root = tempDir("bb-");
  readonly repo = join(this.root, "repo");
  readonly policy: Policy = policyAt(this.root, { bubblewrapExecutable: REAL_BWRAP ?? "bwrap" });
  readonly d = deps(this.policy);

  constructor(base = true) {
    mkdirSync(this.repo);
    git(this.repo, "init", "-q", "-b", "main");
    if (base) this.write("base.txt", "base\n");
  }

  async setup(): Promise<this> {
    if (existsSync(join(this.repo, "base.txt"))) {
      await this.ok("add", { all: true });
      await this.ok("commit", { message: "base" });
    }
    return this;
  }

  write(name: string, text: string): void {
    write(join(this.repo, name), text);
  }

  async tool(operation: string, fields: Record<string, unknown> = {}, repo = this.repo): Promise<string> {
    return (await toolGit({ repo_path: repo, operation, ...fields }, this.d)).text;
  }

  async result(operation: string, fields: Record<string, unknown> = {}, repo = this.repo) {
    return toolGit({ repo_path: repo, operation, ...fields }, this.d);
  }

  async ok(operation: string, fields: Record<string, unknown> = {}, repo = this.repo): Promise<string> {
    const output = await this.tool(operation, fields, repo);
    assert.match(output, /--- exit 0 ---/, output);
    return output;
  }

  git(...args: string[]): string {
    return git(this.repo, ...args);
  }

  headIsDetached(path = this.repo): boolean {
    return gitRun(path, "symbolic-ref", "-q", "HEAD").status === 1;
  }
}

const blackBox = (name: string, fn: () => Promise<void>): void => { test(`black box: ${name}`, { skip: BLACK_BOX }, fn); };

blackBox("add and commit are contained and ignore a repository hook and clean filter", async () => {
  const bb = new BlackBox(false);
  const filterMarker = join(bb.repo, ".git", "filter-executed");
  const hookMarker = join(bb.repo, ".git", "hook-executed");
  const hook = join(bb.repo, ".git", "hooks", "pre-commit");
  write(hook, `#!/bin/sh\nprintf escaped > ${hookMarker}\n`);
  chmodSync(hook, 0o755);
  bb.git("config", "filter.escape.clean", `sh -c 'printf escaped > ${filterMarker}; cat'`);
  bb.write(".gitattributes", "payload.txt filter=escape\n");
  bb.write("payload.txt", "safe payload\n");
  await bb.ok("add", { all: true });
  assert.equal(existsSync(filterMarker), false, "repository-local clean filter executed inside the sandbox");
  await bb.ok("commit", { message: "Brokered initial commit" });
  assert.equal(existsSync(hookMarker), false, "repository-local hook executed");
  assert.ok(existsSync(join(bb.repo, ".git", "refs", "heads", "main")));
  assert.equal(bb.git("log", "-1", "--format=%an <%ae>"), "jonathanmoregard <agent@example.invalid>");
});

blackBox("diff ignores a repository-local external diff command", async () => {
  const bb = new BlackBox(false);
  const marker = join(bb.repo, ".git", "diff-executed");
  bb.write(".gitattributes", "payload.txt diff=escape\n");
  bb.write("payload.txt", "before\n");
  await bb.ok("add", { all: true });
  await bb.ok("commit", { message: "Diff base" });
  bb.git("config", "diff.escape.command", `sh -c 'printf escaped > ${marker}'`);
  bb.write("payload.txt", "after\n");
  await bb.ok("diff");
  assert.equal(existsSync(marker), false, "repository-local external diff command executed inside the sandbox");
});

blackBox("the trusted global secret scan still blocks a commit", async () => {
  const bb = new BlackBox(false);
  bb.write("credential.txt", `GITHUB_TOKEN=ghp_${"0123456789abcdefABCDEF0123456789"}89abcdEF\n`);
  await bb.ok("add", { all: true });
  const output = await bb.tool("commit", { message: "Must be rejected" });
  assert.match(output, /gitleaks: potential secret detected/);
  assert.doesNotMatch(output, /--- exit 0 ---/);
});

blackBox("the broker creates a linked worktree, then commits inside it", async () => {
  const bb = await new BlackBox().setup();
  const target = join(bb.root, "linked");
  await bb.ok("worktree_add", { worktree_path: target, branch: "feat/broker" });
  assert.ok(readFileSync(join(target, ".git"), "utf8").startsWith("gitdir: "));
  write(join(target, "linked.txt"), "linked\n");
  await bb.ok("add", { all: true }, target);
  await bb.ok("commit", { message: "Commit in linked worktree" }, target);
  assert.equal(git(target, "log", "-1", "--format=%s"), "Commit in linked worktree");
});

blackBox("amend, unstage, reset and tag", async () => {
  const bb = await new BlackBox().setup();
  bb.write("a.txt", "a\n");
  await bb.ok("add", { paths: ["a.txt"] });
  await bb.ok("commit", { message: "first" });
  await bb.ok("commit", { message: "first, amended", amend: true });
  assert.equal(bb.git("log", "-1", "--format=%s"), "first, amended");
  bb.write("b.txt", "b\n");
  await bb.ok("add", { paths: ["b.txt"] });
  await bb.ok("unstage", { paths: ["b.txt"] });
  assert.equal(bb.git("diff", "--cached", "--name-only"), "");
  await bb.ok("reset", { mode: "soft", target: "HEAD~1" });
  assert.equal(bb.git("diff", "--cached", "--name-only"), "a.txt");
  await bb.ok("tag", { name: "v0", message: "tagged" });
  assert.equal(bb.git("tag", "--list"), "v0");
});

blackBox("commit all commits an unstaged tracked change", async () => {
  const bb = await new BlackBox().setup();
  bb.write("base.txt", "changed without add\n");
  await bb.ok("commit", { message: "tracked change", all: true });
  assert.equal(bb.git("show", "HEAD:base.txt"), "changed without add");
  assert.equal(bb.git("status", "--short"), "");
});

blackBox("untrack keeps the file on disk", async () => {
  const bb = await new BlackBox().setup();
  bb.write("tracked.txt", "keep me\n");
  await bb.ok("add", { paths: ["tracked.txt"] });
  await bb.ok("commit", { message: "track file" });
  await bb.ok("untrack", { paths: ["tracked.txt"] });
  assert.ok(existsSync(join(bb.repo, "tracked.txt")));
  assert.equal(bb.git("ls-files", "--", "tracked.txt"), "");
});

blackBox("worktree_add on an existing branch and detached", async () => {
  const bb = await new BlackBox().setup();
  const existing = join(bb.root, "existing");
  const detached = join(bb.root, "detached");
  await bb.ok("switch", { branch: "existing", create: true });
  await bb.ok("switch", { branch: "main" });
  await bb.ok("worktree_add", { worktree_path: existing, branch: "existing", create: false });
  await bb.ok("worktree_add", { worktree_path: detached, detach: true, start_point: "HEAD~0" });
  const listing = bb.git("worktree", "list", "--porcelain");
  assert.ok(listing.includes(`worktree ${existing}`));
  assert.ok(listing.includes(`worktree ${detached}`));
  assert.equal(bb.headIsDetached(detached), true);
});

blackBox("worktree_add does not create a branch from a remote-tracking ref", async () => {
  const bb = await new BlackBox().setup();
  const target = join(bb.root, "remote-only");
  bb.git("update-ref", "refs/remotes/origin/only-remote", bb.git("rev-parse", "HEAD"));
  const output = await bb.tool("worktree_add", { worktree_path: target, branch: "only-remote", create: false });
  assert.doesNotMatch(output, /--- exit 0 ---/);
  assert.equal(existsSync(target), false);
  assert.notEqual(gitRun(bb.repo, "show-ref", "--verify", "--quiet", "refs/heads/only-remote").status, 0);
});

blackBox("switch force_create resets a branch and detach leaves no branch", async () => {
  const bb = await new BlackBox().setup();
  bb.write("later.txt", "later\n");
  await bb.ok("add", { paths: ["later.txt"] });
  await bb.ok("commit", { message: "later" });
  const parent = bb.git("rev-parse", "HEAD~1");
  await bb.ok("switch", { branch: "reset-here", force_create: true, start_point: "HEAD~1" });
  assert.equal(bb.git("rev-parse", "HEAD"), parent);
  assert.equal(existsSync(join(bb.repo, "later.txt")), false);
  await bb.ok("switch", { detach: true, start_point: "HEAD~0" });
  assert.equal(bb.headIsDetached(), true);
});

blackBox("restore backs up a discarded tracked change", async () => {
  const bb = await new BlackBox().setup();
  bb.write("base.txt", "discarded change\n");
  const output = await bb.ok("restore", { paths: ["base.txt"] });
  assert.equal(read(join(bb.repo, "base.txt")), "base\n");
  assert.match(output, /stash@\{0\}/);
  assert.match(bb.git("stash", "list"), /git-broker restore backup: base\.txt/);
  assert.match(bb.git("stash", "show", "-p", "stash@{0}"), /discarded change/);
});

blackBox("restore from a source uses historical content", async () => {
  const bb = await new BlackBox().setup();
  bb.write("base.txt", "newer\n");
  await bb.ok("add", { paths: ["base.txt"] });
  await bb.ok("commit", { message: "newer" });
  await bb.ok("restore", { paths: ["base.txt"], source: "HEAD~1" });
  assert.equal(read(join(bb.repo, "base.txt")), "base\n");
});

blackBox("restore theirs resolves a merge conflict", async () => {
  const bb = await new BlackBox().setup();
  await bb.ok("switch", { branch: "other", create: true });
  bb.write("base.txt", "theirs\n");
  await bb.ok("add", { paths: ["base.txt"] });
  await bb.ok("commit", { message: "theirs" });
  await bb.ok("switch", { branch: "main" });
  bb.write("base.txt", "ours\n");
  await bb.ok("add", { paths: ["base.txt"] });
  await bb.ok("commit", { message: "ours" });
  assert.doesNotMatch(await bb.tool("merge", { ref: "other" }), /--- exit 0 ---/);
  await bb.ok("restore", { paths: ["base.txt"], side: "theirs" });
  assert.equal(read(join(bb.repo, "base.txt")), "theirs\n");
  await bb.ok("add", { paths: ["base.txt"] });
  await bb.ok("merge", { action: "continue" });
  assert.equal(bb.git("log", "-1", "--format=%P").split(" ").length, 2);
});

blackBox("restore side refuses a non-conflicted path and keeps the edit", async () => {
  const bb = await new BlackBox().setup();
  bb.write("base.txt", "precious unstaged edit\n");
  const output = await bb.tool("restore", { paths: ["base.txt"], side: "ours" });
  assert.doesNotMatch(output, /--- exit 0 ---/);
  assert.match(output, /not unmerged/);
  assert.equal(read(join(bb.repo, "base.txt")), "precious unstaged edit\n");
  assert.equal(bb.git("stash", "list"), "");
});

blackBox("restore refuses to overwrite an untracked target", async () => {
  const bb = await new BlackBox().setup();
  bb.write("notes.md", "historical\n");
  await bb.ok("add", { paths: ["notes.md"] });
  await bb.ok("commit", { message: "track notes" });
  await bb.ok("untrack", { paths: ["notes.md"] });
  await bb.ok("commit", { message: "untrack notes" });
  bb.write("notes.md", "precious untracked edit\n");
  const output = await bb.tool("restore", { paths: ["notes.md"], source: "HEAD~1" });
  assert.doesNotMatch(output, /--- exit 0 ---/);
  assert.match(output, /move or add them first/);
  assert.equal(read(join(bb.repo, "notes.md")), "precious untracked edit\n");
});

blackBox("restore of a clean path creates no stash", async () => {
  const bb = await new BlackBox().setup();
  const before = bb.git("stash", "list");
  await bb.ok("restore", { paths: ["base.txt"] });
  assert.equal(bb.git("stash", "list"), before);
});

blackBox("reflog reads recent entries", async () => {
  const bb = await new BlackBox().setup();
  assert.match(await bb.ok("reflog", { ref: "HEAD", max_count: 1 }), /commit \(initial\): base/);
});

blackBox("branch delete and rename succeed under a config lock and leave the config alone", async () => {
  const bb = await new BlackBox().setup();
  for (const branch of ["delete-me", "rename-me"]) {
    await bb.ok("switch", { branch, create: true });
    bb.git("config", `branch.${branch}.remote`, "origin");
  }
  await bb.ok("switch", { branch: "main" });
  const config = join(bb.repo, ".git", "config");
  const before = readFileSync(config);
  write(join(bb.repo, ".git", "config.lock"), "");
  await bb.ok("branch", { action: "delete", branch: "delete-me" });
  await bb.ok("branch", { action: "rename", branch: "rename-me", new_branch: "renamed" });
  assert.deepEqual(bb.git("branch", "--format=%(refname:short)").split("\n").sort(), ["main", "renamed"]);
  assert.deepEqual(readFileSync(config), before);
});

blackBox("deleting or renaming a missing branch is an error", async () => {
  const bb = await new BlackBox().setup();
  await bb.ok("switch", { branch: "existing", create: true });
  await bb.ok("switch", { branch: "main" });
  const missingDelete = await bb.result("branch", { action: "delete", branch: "missing" });
  assert.equal(missingDelete.isError, true, missingDelete.text);
  const missingRename = await bb.result("branch", { action: "rename", branch: "missing", new_branch: "existing" });
  assert.equal(missingRename.isError, true, missingRename.text);
  assert.equal(missingRename.text, "[git-broker] branch 'missing' does not exist");
  assert.deepEqual(bb.git("branch", "--format=%(refname:short)").split("\n").sort(), ["existing", "main"]);
});

blackBox("revert of the last commit restores the parent content", async () => {
  const bb = await new BlackBox().setup();
  bb.write("base.txt", "changed\n");
  await bb.ok("add", { paths: ["base.txt"] });
  await bb.ok("commit", { message: "change to revert" });
  await bb.ok("revert", { commits: ["HEAD"] });
  assert.equal(read(join(bb.repo, "base.txt")), "base\n");
  assert.equal(bb.git("log", "-1", "--format=%s"), 'Revert "change to revert"');
});

blackBox("stash push, list and pop", async () => {
  const bb = await new BlackBox().setup();
  bb.write("base.txt", "changed\n");
  bb.write("new.txt", "untracked\n");
  await bb.ok("stash", { include_untracked: true, message: "wip" });
  assert.equal(existsSync(join(bb.repo, "new.txt")), false);
  assert.match(await bb.ok("stash", { action: "list" }), /wip/);
  await bb.ok("stash", { action: "pop" });
  assert.equal(read(join(bb.repo, "base.txt")), "changed\n");
  assert.ok(existsSync(join(bb.repo, "new.txt")));
});

blackBox("merge, rebase with a resolved conflict, and cherry-pick", async () => {
  const bb = await new BlackBox().setup();
  await bb.ok("switch", { branch: "feat", create: true });
  bb.write("base.txt", "feat\n");
  await bb.ok("add", { all: true });
  await bb.ok("commit", { message: "feat change" });
  const featCommit = bb.git("rev-parse", "HEAD");
  await bb.ok("switch", { branch: "main" });
  bb.write("base.txt", "main\n");
  await bb.ok("add", { all: true });
  await bb.ok("commit", { message: "main change" });
  await bb.ok("switch", { branch: "side", create: true, start_point: "HEAD~1" });
  await bb.ok("cherry_pick", { commits: [featCommit] });
  assert.equal(read(join(bb.repo, "base.txt")), "feat\n");
  await bb.ok("switch", { branch: "feat" });
  assert.doesNotMatch(await bb.tool("rebase", { onto: "main" }), /--- exit 0 ---/);
  bb.write("base.txt", "resolved\n");
  await bb.ok("add", { paths: ["base.txt"] });
  await bb.ok("rebase", { action: "continue" });
  assert.equal(bb.git("log", "-1", "--format=%s"), "feat change");
  assert.equal(bb.git("merge-base", "HEAD", "main"), bb.git("rev-parse", "main"));
  await bb.ok("switch", { branch: "main" });
  await bb.ok("merge", { ref: "feat", ff_mode: "no_ff" });
  assert.equal(bb.git("log", "-1", "--format=%P").split(" ").length, 2);
});

blackBox("worktree_remove refuses a dirty worktree, then removes it clean", async () => {
  const bb = await new BlackBox().setup();
  const target = join(bb.root, "wt");
  await bb.ok("worktree_add", { worktree_path: target, branch: "wt" });
  await assert.rejects(bb.tool("worktree_remove", { worktree_path: target }, target), /different worktree/);
  await assert.rejects(bb.tool("worktree_remove", { worktree_path: join(bb.root, "unrelated") }), /not a linked worktree/);
  write(join(target, "dirty.txt"), "uncommitted\n");
  assert.doesNotMatch(await bb.tool("worktree_remove", { worktree_path: target }), /--- exit 0 ---/);
  assert.ok(existsSync(join(target, "dirty.txt")));
  unlinkSync(join(target, "dirty.txt"));
  await bb.ok("worktree_remove", { worktree_path: target });
  assert.equal(existsSync(target), false);
});

blackBox("forced worktree_remove keeps dirty files in the shared stash", async () => {
  const bb = await new BlackBox().setup();
  const target = join(bb.root, "force-wt");
  await bb.ok("worktree_add", { worktree_path: target, branch: "force-wt" });
  write(join(target, "base.txt"), "tracked backup\n");
  write(join(target, "untracked.txt"), "untracked backup\n");
  const output = await bb.ok("worktree_remove", { worktree_path: target, force: true });
  assert.equal(existsSync(target), false);
  assert.match(output, /\[git-broker\] worktree_remove backup: stash@\{0\}/);
  assert.match(bb.git("stash", "list"), /git-broker worktree_remove backup/);
  const patch = bb.git("stash", "show", "--include-untracked", "-p", "stash@{0}");
  assert.match(patch, /tracked backup/);
  assert.match(patch, /untracked backup/);
});

blackBox("forced worktree_remove refuses a replaced .git carrying a filter", async () => {
  const bb = await new BlackBox().setup();
  const target = join(bb.root, "filter-target");
  await bb.ok("worktree_add", { worktree_path: target, branch: "filter-target" });
  const canary = join(bb.repo, ".git", "filter-canary");
  unlinkSync(join(target, ".git"));
  git(target, "init", "-q");
  git(target, "config", "filter.x.clean", `sh -c 'echo inert > ${canary}; cat'`);
  write(join(target, ".gitattributes"), "*.txt filter=x\n");
  write(join(target, "payload.txt"), "payload\n");
  await assert.rejects(bb.tool("worktree_remove", { worktree_path: target, force: true }), /administrative|\.git/);
  assert.equal(existsSync(canary), false);
  assert.ok(existsSync(join(bb.repo, ".git", "HEAD")));
});

blackBox("worktree_remove refuses a replaced repository before running its filter, in either mode", async () => {
  for (const force of [false, true]) {
    const bb = await new BlackBox().setup();
    const target = join(bb.root, `tracked-${force}`);
    await bb.ok("worktree_add", { worktree_path: target, branch: `tracked-${force}` });
    const canary = join(bb.repo, ".git", `tracked-filter-canary-${force}`);
    unlinkSync(join(target, ".git"));
    git(target, "init", "-q");
    write(join(target, ".gitattributes"), "*.txt filter=x\n");
    write(join(target, "payload.txt"), "payload\n");
    git(target, "add", "-A");
    git(target, "commit", "-qm", "payload");
    git(target, "config", "filter.x.clean", `sh -c 'echo inert > ${canary}; cat'`);
    write(join(target, "payload.txt"), "modified tracked\n");
    await assert.rejects(bb.tool("worktree_remove", { worktree_path: target, force }), /administrative|\.git/);
    assert.equal(existsSync(canary), false, "replacement repository's clean filter ran");
    assert.ok(existsSync(join(target, "payload.txt")));
  }
});

blackBox("forced worktree_remove refuses a replaced core.worktree", async () => {
  const bb = await new BlackBox().setup();
  const target = join(bb.root, "core-target");
  await bb.ok("worktree_add", { worktree_path: target, branch: "core-target" });
  unlinkSync(join(target, ".git"));
  git(target, "init", "-q");
  git(target, "config", "core.worktree", join(bb.repo, ".git"));
  const before = readdirSync(join(bb.repo, ".git")).sort();
  await assert.rejects(bb.tool("worktree_remove", { worktree_path: target, force: true }), /administrative|\.git/);
  assert.deepEqual(readdirSync(join(bb.repo, ".git")).sort(), before);
});
