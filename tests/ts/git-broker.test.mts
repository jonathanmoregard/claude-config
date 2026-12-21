// node --test 'tests/ts/git-broker*.test.mts'
//
// runtime/mcps/git-broker/server.mts against the decision table in
// git-broker-fixtures/cases.json: every request is either refused with its
// reason code, or reaches the fake bwrap / gh / wait-for with the argv the
// case names. The fake bwrap runs the git inside it without a sandbox, so
// multi-step operations (restore, worktree_remove) see real git state, but
// with the repository config swapped for the broker's empty one, as inside.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, test } from "node:test";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { connect, connectWith, textOf } from "./_lib/mcp.mts";
import { applySteps, createFixture, expand, type LogEntry, readLog, sandboxedGit, SECRETS, type Step, writePolicy } from "./git-broker-fixtures/fixture.mts";

const SERVER = join(import.meta.dirname, "../../runtime/mcps/git-broker/server.mts");

interface Case {
  name: string;
  tool?: "git" | "github";
  args: Record<string, unknown>;
  steps?: Step[];
  policy?: Record<string, unknown>;
  expect: string;
  git?: string[][];
  gh?: string[][];
  waitFor?: string[][];
  dcg?: string[];
  absent?: string[];
  /** A pattern the reply must match, for refusals that share a reason code. */
  says?: string;
}

const { cases } = JSON.parse(readFileSync(join(import.meta.dirname, "git-broker-fixtures/cases.json"), "utf8")) as { cases: Case[] };

const fx = createFixture();
after(() => fx.dispose());
const deps = { configPath: fx.config, home: fx.home, path: process.env.PATH ?? "", sshAuthSock: fx.sshSock };
let client: Client;
before(async () => {
  client = await connectWith(SERVER, deps);
});
after(() => client.close());

function matches(actual: readonly string[][], expected: readonly string[][]): boolean {
  return actual.length === expected.length &&
    actual.every((argv, i) => argv.length === expected[i]!.length && argv.every((a, j) => expected[i]![j] === "*" || expected[i]![j] === a));
}

function argvOf(log: readonly LogEntry[], prog: string): string[][] {
  return log.filter((e) => e.prog === prog).map((e) => e.argv);
}

/** A request with the case's fields over `repo_path: {repo}`; a null field is left out. */
function requestOf(c: Case): Record<string, unknown> {
  const args = expand({ repo_path: "{repo}", ...c.args }, fx);
  return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== null));
}

async function runCase(c: Case, cl: Client = client): Promise<{ text: string; isError: boolean; log: LogEntry[] }> {
  fx.restore();
  applySteps(fx, c.steps ?? []);
  writePolicy(fx, c.policy ?? {});
  const result = await cl.callTool({ name: c.tool ?? "git", arguments: requestOf(c) });
  if (c.waitFor) {
    for (let i = 0; i < 100 && !readLog(fx).some((e) => e.prog === "wait-for"); i++) await sleep(20);
  }
  return { text: textOf(result), isError: result.isError === true, log: readLog(fx) };
}

describe("decision table", () => {
  for (const c of cases) {
    test(c.name, async () => {
      const { text, isError, log } = await runCase(c);
      const want = expand(c, fx);
      if (want.expect === "allow") {
        assert.doesNotMatch(text, /git-broker refused|Input validation error/, text);
      } else if (want.expect === "schema") {
        assert.ok(isError && text.includes("Input validation error"), text);
      } else if (want.expect === "git-failed") {
        assert.ok(isError && /--- exit [1-9]\d* ---/.test(text), text);
      } else {
        assert.ok(isError, text);
        assert.match(text, new RegExp(`git-broker refused \\[${want.expect}\\]`), text);
      }
      const git = sandboxedGit(log);
      if (want.git) assert.ok(matches(git, want.git), `${text}\nsandboxed git:\n${JSON.stringify(git)}`);
      else assert.deepEqual(git, [], "no sandbox runs");
      const gh = argvOf(log, "gh");
      if (want.gh) assert.ok(matches(gh, want.gh), JSON.stringify(gh));
      else assert.deepEqual(gh, []);
      const waitFor = argvOf(log, "wait-for");
      if (want.waitFor) assert.ok(matches(waitFor, want.waitFor), JSON.stringify(waitFor));
      else assert.deepEqual(waitFor, []);
      if (want.dcg) {
        const asked = log.filter((e) => e.prog === "dcg-command").map((e) => e.command);
        assert.deepEqual(asked, want.dcg);
      }
      for (const path of want.absent ?? []) assert.ok(!existsSync(path), `${path} exists`);
      if (want.says) assert.match(text, new RegExp(want.says));
    });
  }
});

// --- beyond the table: the listed surface, full sandbox argv and env, output, watches ---

const runtimeDir = `/run/user/${process.getuid!()}`;
const hooks = join(fx.home, ".config/git/hooks");
const emptyConfig = join(import.meta.dirname, "../../runtime/mcps/git-broker/empty-git-config");
const fake = (name: string): string => join(fx.fake, name);

async function call(args: Record<string, unknown>, tool = "git", cl: Client = client): Promise<{ text: string; isError: boolean; log: LogEntry[] }> {
  const result = await cl.callTool({ name: tool, arguments: { repo_path: fx.repo, ...args } });
  return { text: textOf(result), isError: result.isError === true, log: readLog(fx) };
}

function fresh(policyOverrides: Record<string, unknown> = {}, steps: Step[] = []): void {
  fx.restore();
  applySteps(fx, steps);
  writePolicy(fx, policyOverrides);
}

const bwrapRuns = (log: readonly LogEntry[]): LogEntry[] => log.filter((e) => e.prog === "bwrap");

function fixedConfig(): string[] {
  return [
    `core.hooksPath=${hooks}`, "core.fsmonitor=false", "core.pager=cat", "pager.status=false", "pager.diff=false",
    "commit.gpgSign=false", "tag.gpgSign=false", "credential.helper=", `credential.https://github.com.helper=!${fake("gh")} auth git-credential`,
    "protocol.allow=never", "protocol.ext.allow=never", "protocol.file.allow=never", "protocol.https.allow=always", "protocol.ssh.allow=always",
    "fetch.recurseSubmodules=false", "push.recurseSubmodules=no", "submodule.recurse=false",
    "remote.origin.uploadpack=git-upload-pack", "remote.origin.receivepack=git-receive-pack",
    `core.sshCommand=/run/current-system/sw/bin/ssh -F /dev/null -oBatchMode=yes -oUserKnownHostsFile=${join(fx.home, ".ssh/known_hosts")} -oGlobalKnownHostsFile=/etc/ssh/ssh_known_hosts`,
    "http.proxy=", "user.name=Fixture Agent", "user.email=agent@example.invalid",
  ].flatMap((v) => ["-c", v]);
}

const SANITIZED = {
  PATH: deps.path, LANG: "C.UTF-8", LC_ALL: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1", GIT_LITERAL_PATHSPECS: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/nonexistent/git-broker-no-grafts", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false", SSH_ASKPASS: "/bin/false",
};
const SANDBOX_ENV = { ...SANITIZED, HOME: fx.home, GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" };
/** The repository git is told to use, so it never discovers one of its own. */
const pinned = (worktree: string, gitDir = join(worktree, ".git"), commonDir = gitDir): Record<string, string> =>
  ({ GIT_DIR: gitDir, GIT_COMMON_DIR: commonDir, GIT_WORK_TREE: worktree });

const sandboxHead = (dirs: string[], networked = false): string[] => [
  "--die-with-parent", "--new-session", "--unshare-all", ...(networked ? ["--share-net"] : []),
  "--ro-bind", "/", "/", "--tmpfs", fx.home, "--tmpfs", "/tmp", "--tmpfs", runtimeDir, "--proc", "/proc", "--dev", "/dev",
  ...dirs.flatMap((d) => ["--dir", d]),
];
const bind = (mode: string, path: string): string[] => [mode, path, path];

describe("listed tools", () => {
  test("git and github list the flat field sets the model knows", async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["git", "github"]);
    const schema = (name: string) => tools.find((t) => t.name === name)!.inputSchema as unknown as { properties: object; required: string[]; additionalProperties: boolean };
    assert.deepEqual(Object.keys(schema("git").properties).sort(), [
      "action", "all", "amend", "branch", "commits", "create", "detach", "ff_mode", "force", "force_create", "include_untracked", "index",
      "max_count", "message", "mode", "name", "new_branch", "onto", "operation", "paths", "ref", "remote", "repo_path", "side", "source",
      "staged", "start_point", "target", "timeout", "url", "worktree_path",
    ]);
    assert.deepEqual(Object.keys(schema("github").properties).sort(),
      ["branch", "failed_only", "kind", "number", "operation", "repo_path", "ruleset_id", "run_id", "timeout", "timeout_s"]);
    for (const name of ["git", "github"]) {
      assert.deepEqual(schema(name).required, ["repo_path", "operation"]);
      assert.equal(schema(name).additionalProperties, false);
    }
  });
});

describe("sandbox argv and env", () => {
  test("status in a linked worktree", async () => {
    fresh();
    const { log } = await call({ repo_path: fx.linked, operation: "status" });
    const [run] = bwrapRuns(log);
    const common = join(fx.repo, ".git");
    assert.deepEqual(run!.argv, [
      ...sandboxHead([join(fx.home, "worktrees"), join(fx.home, "Repos"), fx.repo, join(fx.home, ".config"), join(fx.home, ".config/git")]),
      ...bind("--bind", fx.linked), ...bind("--bind", common), ...bind("--ro-bind", hooks),
      "--ro-bind", emptyConfig, join(common, "config"),
      "--chdir", fx.linked, "--", fake("git"), ...fixedConfig(), "-C", fx.linked, "status", "--short", "--branch",
    ]);
    assert.deepEqual(run!.env, { ...SANDBOX_ENV, ...pinned(fx.linked, join(common, "worktrees/proj-linked"), common) });
  });

  test("https fetch mounts the token dir and names origin on the command line", async () => {
    fresh();
    const { log } = await call({ operation: "fetch" });
    const [run] = bwrapRuns(log);
    const tokens = join(fx.home, ".cache/gh-tokens/host");
    assert.deepEqual(run!.argv, [
      ...sandboxHead([join(fx.home, "Repos"), fx.repo, join(fx.home, ".config"), join(fx.home, ".config/git"), join(fx.home, ".cache"), join(fx.home, ".cache/gh-tokens")], true),
      ...bind("--ro-bind", fx.repo), ...bind("--bind", join(fx.repo, ".git")), ...bind("--ro-bind", hooks), ...bind("--ro-bind", tokens),
      "--ro-bind", emptyConfig, join(fx.repo, ".git/config"),
      "--chdir", fx.repo, "--", fake("git"), ...fixedConfig(),
      "-c", "remote.origin.url=https://github.com/Owner/Proj.git", "-c", "remote.origin.pushurl=https://github.com/Owner/Proj.git",
      "-c", "remote.origin.fetch=+refs/heads/*:refs/remotes/origin/*",
      "-C", fx.repo, "fetch", "--prune", "--no-tags", "origin", "+refs/heads/*:refs/remotes/origin/*",
    ]);
    assert.deepEqual(run!.env, { ...SANDBOX_ENV, ...pinned(fx.repo) });
  });

  test("ssh fetch mounts known_hosts and the agent socket", async () => {
    fresh();
    const { log } = await call({ repo_path: fx.nixos, operation: "fetch" });
    const [run] = bwrapRuns(log);
    const knownHosts = join(fx.home, ".ssh/known_hosts");
    assert.deepEqual(run!.argv.slice(0, run!.argv.indexOf("--chdir")), [
      ...sandboxHead([join(fx.home, "Repos"), fx.nixos, join(fx.home, ".config"), join(fx.home, ".config/git"), join(fx.home, ".ssh")], true),
      ...bind("--ro-bind", fx.nixos), ...bind("--bind", join(fx.nixos, ".git")), ...bind("--ro-bind", hooks), ...bind("--ro-bind", knownHosts),
      ...bind("--ro-bind", fx.sshSock), "--ro-bind", emptyConfig, join(fx.nixos, ".git/config"),
    ]);
    assert.ok(run!.argv.includes("remote.origin.url=git@github.com:jonathanmoregard/nixos-config.git"));
    assert.deepEqual(run!.env, { ...SANDBOX_ENV, ...pinned(fx.nixos), SSH_AUTH_SOCK: fx.sshSock });
  });

  test("clone binds its new target through fd 3 and has no repository config to hide", async () => {
    fresh();
    const target = join(fx.wt, "cloned");
    const { log } = await call({ repo_path: target, operation: "clone", url: "https://github.com/Owner/New.git" });
    const [run] = bwrapRuns(log);
    const tokens = join(fx.home, ".cache/gh-tokens/host");
    assert.deepEqual(run!.argv, [
      ...sandboxHead([join(fx.home, ".config"), join(fx.home, ".config/git"), join(fx.home, ".cache"), join(fx.home, ".cache/gh-tokens"), fx.wt], true),
      ...bind("--ro-bind", hooks), ...bind("--ro-bind", tokens), "--bind-fd", "3", target,
      "--chdir", target, "--", fake("git"), ...fixedConfig(),
      "clone", "--no-recurse-submodules", "--origin", "origin", "--", "https://github.com/Owner/New.git", target,
    ]);
  });

  test("worktree_add binds the new worktree through fd 3, the source read-only", async () => {
    fresh();
    const target = join(fx.wt, "added");
    const { text, log } = await call({ operation: "worktree_add", worktree_path: target, branch: "feat/added" });
    assert.doesNotMatch(text, /refused/, text);
    const [run] = bwrapRuns(log);
    assert.deepEqual(run!.argv.slice(run!.argv.indexOf("--dir", 0)), [
      "--dir", join(fx.home, "Repos"), "--dir", fx.repo, "--dir", join(fx.home, ".config"), "--dir", join(fx.home, ".config/git"), "--dir", fx.wt,
      ...bind("--ro-bind", fx.repo), ...bind("--bind", join(fx.repo, ".git")), ...bind("--ro-bind", hooks),
      "--bind-fd", "3", target, "--ro-bind", emptyConfig, join(fx.repo, ".git/config"),
      "--chdir", fx.repo, "--", fake("git"), ...fixedConfig(), "-C", fx.repo, "worktree", "add", "--no-track", "-b", "feat/added", target,
    ]);
    assert.ok(existsSync(join(target, "a.txt")));
  });

  test("stash and forced worktree_remove run without literal pathspecs", async () => {
    const { GIT_LITERAL_PATHSPECS: _, ...withoutLiteral } = { ...SANDBOX_ENV, ...pinned(fx.repo) };
    fresh({}, [{ do: "write", path: "{repo}/a.txt", text: "changed\n" }]);
    for (const run of bwrapRuns((await call({ operation: "stash" })).log)) assert.deepEqual(run.env, withoutLiteral);
    fresh();
    const removed = await call({ operation: "worktree_remove", worktree_path: fx.linked, force: true });
    assert.ok(bwrapRuns(removed.log).length >= 3, removed.text);
    for (const run of bwrapRuns(removed.log)) assert.deepEqual(run.env, withoutLiteral);
    fresh();
    for (const run of bwrapRuns((await call({ operation: "worktree_remove", worktree_path: fx.linked })).log)) assert.deepEqual(run.env, { ...SANDBOX_ENV, ...pinned(fx.repo) });
  });

  test("a forced worktree_remove that cannot rmdir its mount still reports the stash backup", async () => {
    fresh({}, [{ do: "write", path: "{linked}/dirty.txt", text: "unsaved\n" }, { do: "mode", name: "bwrap-keep-mount" }]);
    const removed = await call({ operation: "worktree_remove", worktree_path: fx.linked, force: true });
    assert.match(removed.text, /worktree removed/);
    assert.match(removed.text, /worktree_remove backup: stash@\{0\}/);
  });

  test("discovery runs no git on the host; a push resolves only origin there, against the identified repository", async () => {
    const hostGit = (log: readonly LogEntry[]): LogEntry[] => log.filter((e) => e.prog === "git" && e.argv[0] === "-C");
    fresh();
    assert.deepEqual(hostGit((await call({ repo_path: fx.linked, operation: "status" })).log), []);
    fresh();
    const pushed = hostGit((await call({ operation: "push" })).log);
    assert.deepEqual(pushed.map((e) => e.argv), [["-C", fx.repo, "remote", "get-url", "--push", "--all", "origin"]]);
    assert.deepEqual(pushed[0]!.env, { ...SANITIZED, HOME: "/nonexistent", GIT_OPTIONAL_LOCKS: "0", ...pinned(fx.repo) });
  });

  test("the nixos gate reads in an offline, read-only sandbox with the repository config hidden", async () => {
    fresh({}, [{ do: "git", repo: "{nixos}", args: ["commit", "-q", "--allow-empty", "-m", "plain change"] }]);
    const { text, log } = await call({ repo_path: fx.nixos, operation: "push" });
    assert.match(text, /refused \[nixos-checklist\]/, text);
    const [read] = bwrapRuns(log);
    assert.deepEqual(read!.argv, [
      ...sandboxHead([join(fx.home, "Repos"), fx.nixos, join(fx.home, ".config"), join(fx.home, ".config/git")]),
      ...bind("--ro-bind", fx.nixos), ...bind("--ro-bind", join(fx.nixos, ".git")), ...bind("--ro-bind", hooks),
      "--ro-bind", emptyConfig, join(fx.nixos, ".git/config"),
      "--chdir", fx.nixos, "--", fake("git"), ...fixedConfig(), "-C", fx.nixos, "log", "-1", "--format=%B",
    ]);
    assert.deepEqual(read!.env, { ...SANDBOX_ENV, ...pinned(fx.nixos) });
  });

  test("a broker empty-config file that is not the shipped one breaks the boundary", async () => {
    fresh();
    const bogus = join(fx.root, "bogus-empty-config");
    writeFileSync(bogus, "[core]\n");
    const other = await connectWith(SERVER, { ...deps, emptyGitConfig: bogus });
    try {
      const { text, isError, log } = await call({ operation: "status" }, "git", other);
      assert.ok(isError && text.includes("git-broker refused [boundary]"), text);
      assert.deepEqual(bwrapRuns(log), []);
    } finally {
      await other.close();
    }
  });
});

describe("the agent socket", () => {
  test("an SSH_AUTH_SOCK outside the user runtime dir breaks the boundary", async () => {
    fresh();
    const outside = join(fx.root, "agent.sock");
    writeFileSync(outside, "");
    const other = await connectWith(SERVER, { ...deps, sshAuthSock: outside });
    try {
      const { text, isError, log } = await call({ repo_path: fx.nixos, operation: "fetch" }, "git", other);
      assert.ok(isError && text.includes("git-broker refused [boundary]"), text);
      assert.deepEqual(bwrapRuns(log), []);
    } finally {
      await other.close();
    }
  });
});

describe("output", () => {
  test("a credential in git output is redacted", async () => {
    fresh({}, [{ do: "write", path: "{repo}/a.txt", text: `token=${SECRETS.githubToken}\n` }]);
    const { text } = await call({ operation: "diff" });
    assert.ok(text.includes("token="), text);
    assert.ok(!text.includes(SECRETS.githubToken), text);
    assert.match(text, /--- exit 0 ---/);
  });

  test("output is cut to the policy limit", async () => {
    fresh({ outputLimitChars: 40 });
    const { text } = await call({ operation: "log" });
    assert.equal(text, `${text.slice(0, 40)}\n[git-broker] output truncated`);
  });

  test("a timeout stops the sandbox and says it is not a rollback", async () => {
    fresh({}, [{ do: "mode", name: "bwrap-sleep" }]);
    const started = Date.now();
    const { text, isError, log } = await call({ operation: "status", timeout: 300 });
    assert.ok(Date.now() - started < 10_000);
    assert.ok(isError, text);
    assert.match(text, /not a rollback/);
    assert.match(text, /--- timed out ---/);
    const pid = bwrapRuns(log)[0]!.pid!;
    for (let i = 0; i < 50 && alive(pid); i++) await sleep(20);
    assert.ok(!alive(pid), "the timed-out sandbox is gone");
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const statusFile = (kind: string, number: number): string => join(fx.watch, "owner/proj", `${kind}-${number}.json`);
const readStatus = (kind: string, number: number): Record<string, unknown> => JSON.parse(readFileSync(statusFile(kind, number), "utf8")) as Record<string, unknown>;

async function until(what: string, check: () => boolean): Promise<void> {
  for (let i = 0; i < 250; i++) {
    if (check()) return;
    await sleep(20);
  }
  assert.fail(`timed out waiting for ${what}`);
}

const watch = (number: number, cl: Client = client) => call({ operation: "watch", kind: "pr", number, timeout_s: 60 }, "github", cl);
const watchers = (): LogEntry[] => readLog(fx).filter((e) => e.prog === "wait-for");

describe("watches", () => {
  test("a watch publishes watching, then its redacted last line", async () => {
    fresh({}, [{ do: "mode", name: "wait-hold" }, { do: "mode", name: "wait-line", text: `progress\nchecks failed ${SECRETS.githubToken}\n` },
      { do: "mode", name: "wait-rc", text: "4" }]);
    const { text } = await watch(3);
    assert.match(text, /Status file: .*owner\/proj\/pr-3\.json/);
    const watching = readStatus("pr", 3);
    assert.equal(watching.state, "watching");
    assert.deepEqual([watching.kind, watching.repo, watching.number, watching.timeout_s], ["pr", "owner/proj", 3, 60]);
    rmSync(join(fx.mode, "wait-hold"));
    await until("the watch to finish", () => readStatus("pr", 3).state === "done");
    const done = readStatus("pr", 3);
    assert.equal(done.watch_id, watching.watch_id);
    assert.equal(done.exit, 4);
    assert.match(String(done.line), /^checks failed /);
    assert.ok(!String(done.line).includes(SECRETS.githubToken));
    assert.deepEqual(readdirSync(join(fx.watch, "owner/proj")).sort(), [`.pr-3.json.${String(done.watch_id)}`, "pr-3.json"]);
  });

  test("a second start replaces the first and stops its watcher", async () => {
    fresh({}, [{ do: "mode", name: "wait-hold" }]);
    await watch(5);
    const first = readStatus("pr", 5);
    await until("the first watcher", () => watchers().length === 1);
    await watch(5);
    const second = readStatus("pr", 5);
    assert.notEqual(second.watch_id, first.watch_id);
    await until("the first watcher to stop", () => !alive(watchers()[0]!.pid!));
    assert.equal(readStatus("pr", 5).state, "watching");
    rmSync(join(fx.mode, "wait-hold"));
    await until("the second watch to finish", () => readStatus("pr", 5).state === "done");
    assert.equal(readStatus("pr", 5).watch_id, second.watch_id);
  });

  test("sixteen live watches are the limit; replacing one of them is not a new one", async () => {
    fresh({}, [{ do: "mode", name: "wait-hold" }]);
    for (let n = 100; n < 116; n++) assert.doesNotMatch((await watch(n)).text, /refused/);
    const over = await watch(116);
    assert.ok(over.isError && over.text.includes("git-broker refused [watch-limit]"), over.text);
    assert.doesNotMatch((await watch(100)).text, /refused/);
    rmSync(join(fx.mode, "wait-hold"));
    await until("all sixteen to finish", () => Array.from({ length: 16 }, (_, i) => readStatus("pr", 100 + i).state).every((s) => s === "done"));
  });

  test("a watch replaced by another broker never overwrites the newer status", async () => {
    fresh({}, [{ do: "mode", name: "wait-hold" }]);
    const other = await connectWith(SERVER, deps);
    try {
      await watch(8);
      await watch(8, other);
      const newer = readStatus("pr", 8);
      rmSync(join(fx.mode, "wait-hold"));
      await until("both watchers to exit", () => watchers().length === 2 && watchers().every((e) => !alive(e.pid!)));
      await until("the newer watch to finish", () => readStatus("pr", 8).state === "done");
      await sleep(100);
      assert.equal(readStatus("pr", 8).watch_id, newer.watch_id);
    } finally {
      await other.close();
    }
  });

  test("SIGTERM to the broker marks its watches stopped and kills the watchers", async () => {
    fresh({}, [{ do: "mode", name: "wait-hold" }]);
    const transport = new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dirname, "_lib/serve.mts"), SERVER, JSON.stringify(deps)], stderr: "inherit" });
    const own = new Client({ name: "git-broker-test", version: "1.0.0" });
    await own.connect(transport);
    await watch(9, own);
    await until("the watcher", () => watchers().length === 1);
    process.kill(transport.pid!, "SIGTERM");
    await until("the stopped status", () => readStatus("pr", 9).state === "done");
    const stopped = readStatus("pr", 9);
    assert.equal(stopped.exit, 1);
    assert.match(String(stopped.line), /stopped because the git broker exited/);
    await until("the watcher to die", () => !alive(watchers()[0]!.pid!));
    await own.close();
  });
});

describe("the real entry over stdio", () => {
  test("lists both tools and refuses an invalid request without running anything", async () => {
    const real = await connect([SERVER], { PATH: deps.path, HOME: fx.home });
    try {
      const { tools } = await real.listTools();
      assert.deepEqual(tools.map((t) => t.name).sort(), ["git", "github"]);
      const result = await real.callTool({ name: "git", arguments: { repo_path: fx.repo, operation: "status", shell: "true" } });
      assert.ok(result.isError === true && textOf(result).includes("Input validation error"), textOf(result));
      const refused = await real.callTool({ name: "git", arguments: { repo_path: "/nonexistent-git-broker-path", operation: "status" } });
      assert.ok(refused.isError === true && /git-broker refused \[[a-z-]+\]/.test(textOf(refused)), textOf(refused));
    } finally {
      await real.close();
    }
  });
});
