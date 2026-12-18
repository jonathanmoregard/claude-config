// node --test tests/ts/github-mux.test.mts
//
// Contract tests for the github-mux MCP server: routing and config as pure
// functions, then the real mux over stdio against fake child servers
// (github-mux-fake-child.mts), then its registration in runtime/.
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { CallToolResult } from "@modelcontextprotocol/server";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import {
  ConfigError, RoutingError, childArgvs, loadConfig, parseConfig, route, toolSetMismatch,
} from "../../runtime/mcps/github-mux/server.mts";

const RUNTIME = new URL("../../runtime/", import.meta.url).pathname;
const SERVER = join(RUNTIME, "mcps/github-mux/server.mts");
const TRACKED_CONFIG = join(RUNTIME, "mcps/github-mux/config.json");
// Test-only, so it lives beside this suite rather than under runtime/, where
// it would be projected into ~/.claude.
const FAKE_CHILD = new URL("./github-mux-fake-child.mts", import.meta.url).pathname;

// Write tools no agent may reach: merging, review approval, branch updates,
// workflow dispatch, direct content writes. Dropping any of these from a child
// lets an agent merge, deploy or act as the account owner.
const FORBIDDEN_TOOLS = [
  "merge_pull_request", "pull_request_review_write", "delete_file", "create_repository", "fork_repository",
  "create_branch", "create_or_update_file", "push_files", "update_pull_request_branch", "actions_run_trigger",
];

function config(overrides: Record<string, unknown> = {}) {
  return parseConfig({
    command: "/bin/true",
    sharedArgs: ["--toolsets", "repos"],
    defaultOwners: ["jonathanmoregard"],
    ownerChildren: { klaffat: ["--owner", "klaffat"] },
    ...overrides,
  });
}

describe("route", () => {
  const cfg = config();
  const r = (args: Record<string, unknown>) => route(args, cfg);
  const each = (queries: string[], expected: string | null) => {
    for (const query of queries) assert.equal(r({ query }), expected, query);
  };

  test("owner arg naming a mapped owner goes to its child", () => {
    assert.equal(r({ owner: "klaffat", repo: "x" }), "klaffat");
  });
  test("owner arg is case-insensitive", () => {
    assert.equal(r({ owner: "KlAffat", repo: "x" }), "klaffat");
  });
  test("default owner goes to the default child", () => {
    assert.equal(r({ owner: "jonathanmoregard", repo: ".claude" }), null);
  });
  test("unknown owner goes to the default child", () => {
    assert.equal(r({ owner: "torvalds", repo: "linux" }), null);
  });
  test("org arg routes like owner", () => {
    assert.equal(r({ org: "klaffat", team_slug: "core" }), "klaffat");
  });
  test("tool without owner goes to the default child", () => {
    assert.equal(r({}), null);
    assert.equal(r({ user: "klaffat" }), null);
  });
  test("query repo: qualifier names the owner", () => {
    assert.equal(r({ query: "repo:klaffat/app is:open bug" }), "klaffat");
  });
  test("query org: user: owner: qualifiers name the owner", () => {
    each(["org:klaffat bug", "user:Klaffat bug", "owner:klaffat bug", "ORG:klaffat"], "klaffat");
  });
  test("quoted qualifier value", () => {
    assert.equal(r({ query: 'org:"klaffat" "two words"' }), "klaffat");
  });
  test("query without qualifiers goes to the default child", () => {
    assert.equal(r({ query: "flaky test is:open" }), null);
  });
  test("negated qualifier does not select a child", () => {
    assert.equal(r({ query: "-org:klaffat bug" }), null);
  });
  test("unknown owner does not constrain a mapped one", () => {
    assert.equal(r({ query: "repo:klaffat/app repo:torvalds/linux" }), "klaffat");
  });
  test("owners of different children conflict", () => {
    assert.throws(() => r({ query: "repo:klaffat/app repo:jonathanmoregard/.claude" }), (err: unknown) => {
      assert.ok(err instanceof RoutingError);
      assert.match(err.message, /klaffat/);
      assert.match(err.message, /jonathanmoregard/);
      return true;
    });
  });
  test("owner arg and query qualifier conflict", () => {
    assert.throws(() => r({ owner: "jonathanmoregard", query: "repo:klaffat/app" }), RoutingError);
  });
  test("owner arg and matching query qualifier agree", () => {
    assert.equal(r({ owner: "klaffat", query: "org:klaffat is:open" }), "klaffat");
  });
  test("unbalanced quote still routes", () => {
    assert.equal(r({ query: 'repo:klaffat/app "unterminated' }), "klaffat");
  });
  test("non-string owner is ignored", () => {
    assert.equal(r({ owner: 42, query: null }), null);
  });
  test("apostrophes in free text do not hide qualifiers", () => {
    // GitHub search quotes with " only; an apostrophe is plain text.
    each(["doesn't repo:klaffat/app can't", "it's org:klaffat", "user:klaffat won't start",
      "o'brien's 'quoted' owner:klaffat"], "klaffat");
  });
  test("double-quoted phrases do not hide qualifiers", () => {
    each(['"crash on start" repo:klaffat/app', 'repo:klaffat/app "it\'s broken"', '"two" "phrases" org:klaffat'],
      "klaffat");
  });
  test("a qualifier inside a quoted phrase is search text", () => {
    each(['"repo:klaffat/app"', 'bug "org:klaffat is broken"', '"see owner:klaffat" "and user:klaffat"'], null);
  });
  test("a quoted phrase does not conflict with a real qualifier", () => {
    assert.equal(r({ query: 'repo:jonathanmoregard/.claude "repo:klaffat/app"' }), null);
    assert.equal(r({ query: '"repo:jonathanmoregard/x" repo:klaffat/app' }), "klaffat");
  });
  test("quoted qualifier value next to a quoted phrase", () => {
    assert.equal(r({ query: '"user:jonathanmoregard" org:"klaffat" "x"' }), "klaffat");
  });
  test("parenthesised qualifiers name the owner", () => {
    each(["(repo:klaffat/app OR repo:klaffat/web) bug", "(org:klaffat)", "bug (user:klaffat)"], "klaffat");
  });
  test("mixed-case qualifier and owner", () => {
    each(["Repo:KLAFFAT/App doesn't", "oRg:KlAffat", 'Owner:"KLAFFAT"'], "klaffat");
  });
  test("negated qualifier is ignored next to apostrophes and parens", () => {
    each(["can't -org:klaffat", "(-repo:klaffat/app) isn't"], null);
  });
  test("a qualifier word inside another term is not a qualifier", () => {
    each(["subrepo:klaffat/app", "my-org:klaffat", "foo_user:klaffat"], null);
  });
  test("a non-ASCII word character also joins the qualifier to its term", () => {
    // Python's \w, which the mux was first written against, is Unicode-aware.
    each(["åorg:klaffat", "ärepo:klaffat/app", "²user:klaffat"], null);
  });
  test("an apostrophe does not hide a conflict", () => {
    assert.throws(() => r({ query: "don't repo:klaffat/a repo:jonathanmoregard/b" }), RoutingError);
  });
});

describe("config", () => {
  test("every child gets the shared args after its own", () => {
    const argvs = childArgvs(config());
    assert.deepEqual(argvs.get(null), ["/bin/true", "--toolsets", "repos"]);
    assert.deepEqual(argvs.get("klaffat"), ["/bin/true", "--owner", "klaffat", "--toolsets", "repos"]);
  });
  test("owner keys are normalised to lowercase", () => {
    assert.equal(route({ owner: "klaffat" }, config({ ownerChildren: { Klaffat: ["--owner", "klaffat"] } })), "klaffat");
  });
  test("an owner both default and mapped is rejected", () => {
    assert.throws(() => config({ defaultOwners: ["klaffat"] }), ConfigError);
  });
  test("an invalid owner login is rejected", () => {
    assert.throws(() => config({ ownerChildren: { "not a login": [] } }), ConfigError);
  });
  test("an unknown config key is rejected", () => {
    assert.throws(() => config({ extra: true }), ConfigError);
  });
  test("the tracked config excludes the forbidden tools in every child", () => {
    const argvs = childArgvs(loadConfig(TRACKED_CONFIG));
    assert.ok(argvs.has("klaffat"));
    for (const [owner, argv] of argvs) {
      const at = argv.indexOf("--exclude-tools");
      assert.ok(at >= 0, `${owner}: no --exclude-tools`);
      const excluded = new Set((argv[at + 1] ?? "").split(","));
      for (const tool of FORBIDDEN_TOOLS) assert.ok(excluded.has(tool), `${owner} does not exclude ${tool}`);
    }
  });
  test("the tracked config's klaffat child selects the klaffat installation", () => {
    assert.deepEqual(childArgvs(loadConfig(TRACKED_CONFIG)).get("klaffat")?.slice(1, 3), ["--owner", "klaffat"]);
  });
});

describe("tool set", () => {
  test("identical sets have no difference", () => {
    assert.equal(toolSetMismatch(["a", "b"], ["b", "a"]), null);
  });
  test("a difference names the missing and extra tools", () => {
    const message = toolSetMismatch(["a", "b"], ["a", "merge_pull_request"]);
    assert.ok(message !== null);
    assert.match(message, /\bb\b/);
    assert.match(message, /merge_pull_request/);
  });
});

const FAKE_TOOLS = "get_me,list_pull_requests,search_issues,crash";

describe("mux over stdio", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), "github-mux-"));
    dirs.push(dir);
    return dir;
  }

  /** A config whose children are fake children, the klaffat one with `klaffatArgs`. */
  function muxConfig(klaffatArgs: string[], extraShared: string[] = []): string {
    const dir = tmp();
    const launcher = join(dir, "fake-child.sh");
    writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CHILD}" "$@"\n`);
    chmodSync(launcher, 0o755);
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({
      command: launcher,
      sharedArgs: ["--tools", FAKE_TOOLS, "--instructions", "fake guidance", ...extraShared],
      defaultOwners: ["jonathanmoregard"],
      ownerChildren: { klaffat: klaffatArgs },
    }));
    return configPath;
  }

  /** Exit status of a mux that is never spoken to. */
  async function muxExit(args: string[]): Promise<number> {
    try {
      await promisify(execFile)(process.execPath, [SERVER, ...args], { timeout: 30_000 });
      return 0;
    } catch (err) {
      return (err as { code?: number }).code ?? -1;
    }
  }

  type Handshake = { instructions: string | undefined; serverName: string | undefined };

  /**
   * Run `body` against a real mux whose klaffat child gets `klaffatArgs`; the
   * mux is shut down after. Returns what the handshake said, which the client
   * forgets on close.
   */
  async function withMux(
    klaffatArgs: string[], body: (client: Client) => Promise<void> = async () => {},
  ): Promise<Handshake> {
    const configPath = muxConfig(klaffatArgs);
    const dir = tmp();
    const errlog = openSync(join(dir, "mux.stderr"), "w");
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [SERVER, "--config", configPath], stderr: errlog,
      }));
      const handshake = { instructions: client.getInstructions(), serverName: client.getServerVersion()?.name };
      await body(client);
      return handshake;
    } finally {
      await client.close();
      closeSync(errlog);
    }
  }

  async function call(client: Client, name: string, args: Record<string, unknown>): Promise<[CallToolResult, string]> {
    const result = await client.callTool({ name, arguments: args });
    const first = result.content[0];
    return [result, first?.type === "text" ? first.text : ""];
  }

  async function answeredBy(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
    const [result, text] = await call(client, name, args);
    assert.ok(!result.isError, text);
    return (JSON.parse(text) as { label: string }).label;
  }

  async function assertProcessGone(pid: number): Promise<void> {
    for (const deadline = Date.now() + 3000; Date.now() < deadline; await sleep(100)) {
      try { process.kill(pid, 0); } catch { return; }
    }
    process.kill(pid, "SIGKILL");
    assert.fail(`child ${pid} outlived the mux`);
  }

  test("lists the default child's tools and instructions once", async () => {
    let names: string[] = [];
    const init = await withMux(["--label", "klaffat"], async (c) => {
      names = (await c.listTools()).tools.map((t) => t.name);
    });
    assert.deepEqual(names.sort(), FAKE_TOOLS.split(",").sort());
    assert.ok(init.instructions?.startsWith("fake guidance"), init.instructions);
    assert.equal(init.serverName, "github");
  });

  test("the instructions tell how searches reach mapped owners", async () => {
    const { instructions } = await withMux(["--label", "klaffat"]);
    assert.ok(instructions?.startsWith("fake guidance"), instructions);
    const added = (instructions ?? "").slice("fake guidance".length);
    assert.match(added, /klaffat/);
    for (const qualifier of ["org:", "repo:", "user:", "owner:"]) assert.ok(added.includes(qualifier), qualifier);
    assert.doesNotMatch(added, /jonathanmoregard/);
  });

  test("a slow child starts in the background and serves its first call", async () => {
    const started = Date.now();
    await withMux(["--label", "klaffat", "--start-delay", "6"], async (c) => {
      assert.equal(await answeredBy(c, "get_me", {}), "personal");
      assert.ok(Date.now() - started < 5000);
      assert.equal(await answeredBy(c, "list_pull_requests", { owner: "klaffat", repo: "app" }), "klaffat");
    });
  });

  test("a hung child blocks neither initialize nor shutdown", async () => {
    const pidFile = join(tmp(), "klaffat.pid");
    const started = Date.now();
    await withMux(["--label", "klaffat", "--start-delay", "3600", "--pid-file", pidFile], async (c) => {
      assert.equal(await answeredBy(c, "get_me", {}), "personal");
      assert.ok(Date.now() - started < 5000);
      // Shut down only once the child is up and stuck before its handshake.
      while (!existsSync(pidFile)) await sleep(50);
    });
    assert.ok(Date.now() - started < 15000);
    await assertProcessGone(Number(readFileSync(pidFile, "utf8")));
  });

  test("a ready child gets a graceful stdio shutdown", async () => {
    const exitFile = join(tmp(), "klaffat.exit");
    await withMux(["--label", "klaffat", "--exit-file", exitFile], async (c) => {
      assert.equal(await answeredBy(c, "get_me", { owner: "klaffat" }), "klaffat");
    });
    // Written only when the child saw its stdin close and returned, not when it was killed.
    for (let i = 0; i < 50 && !existsSync(exitFile); i++) await sleep(20);
    assert.ok(existsSync(exitFile), "klaffat child was killed, not shut down");
  });

  test("routes calls to the owning child", async () => {
    await withMux(["--label", "klaffat"], async (c) => {
      assert.equal(await answeredBy(c, "get_me", {}), "personal");
      assert.equal(await answeredBy(c, "list_pull_requests", { owner: "klaffat", repo: "app" }), "klaffat");
      assert.equal(await answeredBy(c, "list_pull_requests", { owner: "jonathanmoregard", repo: ".claude" }), "personal");
      assert.equal(await answeredBy(c, "search_issues", { query: "repo:klaffat/app bug" }), "klaffat");
    });
  });

  test("arguments reach the child unchanged", async () => {
    const args = { owner: "klaffat", repo: "app", perPage: 5 };
    await withMux(["--label", "klaffat"], async (c) => {
      const [, text] = await call(c, "list_pull_requests", args);
      assert.deepEqual((JSON.parse(text) as { arguments: unknown }).arguments, args);
    });
  });

  test("conflicting owners return a tool error and the mux survives", async () => {
    await withMux(["--label", "klaffat"], async (c) => {
      const [result, text] = await call(c, "search_issues", { query: "repo:klaffat/a repo:jonathanmoregard/b" });
      assert.equal(result.isError, true);
      assert.match(text, /klaffat/);
      assert.equal(await answeredBy(c, "get_me", {}), "personal");
    });
  });

  test("an unlisted tool is refused, not forwarded", async () => {
    await withMux(["--label", "klaffat", "--extra-tools", "merge_pull_request"], async (c) => {
      // The default child would echo any name it is sent, so only the mux's own allow-list can stop this call.
      const [result, text] = await call(c, "merge_pull_request", { owner: "jonathanmoregard", repo: "x" });
      assert.equal(result.isError, true);
      assert.ok(!text.includes('"label"'), text);
    });
  });

  test("a child with a different tool set is fenced off", async () => {
    await withMux(["--label", "klaffat", "--extra-tools", "merge_pull_request"], async (c) => {
      const names = new Set((await c.listTools()).tools.map((t) => t.name));
      assert.ok(!names.has("merge_pull_request"));
      const [result, text] = await call(c, "list_pull_requests", { owner: "klaffat", repo: "app" });
      assert.equal(result.isError, true);
      assert.match(text, /merge_pull_request/);
      assert.equal(await answeredBy(c, "get_me", {}), "personal");
    });
  });

  test("a child that fails to start yields errors, not a dead mux", async () => {
    await withMux(["--fail-start"], async (c) => {
      const [result, text] = await call(c, "list_pull_requests", { owner: "klaffat", repo: "app" });
      assert.equal(result.isError, true);
      assert.match(text, /klaffat/);
      assert.equal(await answeredBy(c, "get_me", {}), "personal");
    });
  });

  test("a child crash mid-call yields an error, not a dead mux", async () => {
    await withMux(["--label", "klaffat"], async (c) => {
      let [result] = await call(c, "crash", { owner: "klaffat" });
      assert.equal(result.isError, true);
      assert.equal(await answeredBy(c, "get_me", {}), "personal");
      [result] = await call(c, "get_me", { owner: "klaffat" });
      assert.equal(result.isError, true);
    });
  });

  test("an unusable config or command line exits 2 before any child starts", async () => {
    const dir = tmp();
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ command: "/bin/true", sharedArgs: [], defaultOwners: [], ownerChildren: {}, x: 1 }));
    assert.equal(await muxExit(["--config", bad]), 2);
    assert.equal(await muxExit(["--config", join(dir, "absent.json")]), 2);
    assert.equal(await muxExit([]), 2);
    assert.equal(await muxExit(["--config", bad, "--surprise"]), 2);
  });

  test("a default child that fails to start ends the mux with status 1", async () => {
    assert.equal(await muxExit(["--config", muxConfig(["--label", "klaffat"], ["--fail-start"])]), 1);
  });
});

// Every GitHub App installation is reached through the one `github` mux entry:
// a second direct registration would list every GitHub tool twice per session
// and could carry a different --exclude-tools list than the mux enforces.
describe("registration", () => {
  const LIVE = "/home/jonathan/.claude/";
  const MUX_SERVER = `${LIVE}mcps/github-mux/server.mts`;
  const MUX_CONFIG = `${LIVE}mcps/github-mux/config.json`;
  type Entry = { command?: string; args?: string[] };
  const servers = JSON.parse(readFileSync(join(RUNTIME, "mcp-servers.json"), "utf8")) as Record<string, Entry>;

  test("the child wrapper is never registered directly", () => {
    for (const [name, cfg] of Object.entries(servers)) {
      const argv = [cfg.command ?? "", ...(cfg.args ?? [])];
      assert.ok(!argv.some((arg) => arg.split("/").at(-1) === "github-app-mcp-server"),
        `${name} launches github-app-mcp-server directly; route it through github-mux`);
    }
  });

  // The packaged wrapper (nixos-config) runs server.mts with its node_modules
  // and passes --config itself; the projected checkout has no node_modules.
  test("the github entry runs the packaged mux, which ships its server and config", () => {
    assert.equal(servers["github"]?.command, "/etc/profiles/per-user/jonathan/bin/github-mux");
    assert.deepEqual(servers["github"]?.args, []);
    for (const path of [MUX_SERVER, MUX_CONFIG]) assert.ok(existsSync(join(RUNTIME, path.slice(LIVE.length))), path);
  });

  test("github permissions name the mux only", () => {
    const settings = JSON.parse(readFileSync(join(RUNTIME, "settings.json"), "utf8")) as {
      permissions?: { allow?: string[]; deny?: string[] };
    };
    const rules = [...(settings.permissions?.allow ?? []), ...(settings.permissions?.deny ?? [])];
    for (const rule of rules.filter((r) => r.startsWith("mcp__github"))) {
      assert.equal(rule.split("__")[1], "github", `${rule} names a retired server`);
    }
  });
});
