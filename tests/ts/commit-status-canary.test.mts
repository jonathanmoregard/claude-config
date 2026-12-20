// node --test tests/ts/commit-status-canary.test.mts
// A repository's own .git/config can name programs Git runs: core.fsmonitor,
// a clean or smudge filter, diff.external, a textconv driver, and, with
// diff.submodule=diff, the submodule's own diff.external. The global/system
// overrides do not reach it. open_review, open_smoke and artl-record must run
// none.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { BLOCKS, call, commitFile, connect, g, makeRepo, PKG, tmp, write } from "./commit-status-fixtures.mts";

const VECTORS = ["fsmonitor", "clean", "smudge", "ext", "textconv", "subext"] as const;

function hostileRepo() {
  const root = tmp("canary");
  const canaries = join(root, "canaries");
  write(join(canaries, ".keep"), "");
  const script = (name: string) => {
    const path = join(root, `${name}.sh`);
    // clean and textconv must still pass the content through for Git to carry on.
    const passthrough = name === "clean" || name === "smudge" ? "cat\n" : name === "textconv" ? "cat \"$1\"\n" : "";
    writeFileSync(path, `#!/bin/sh\ntouch '${join(canaries, name)}'\n${passthrough}exit 0\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const sub = join(root, "sub-origin");
  g(root, "init", "-q", sub);
  commitFile(sub, "s.txt", "s\n");
  const repo = makeRepo(root);
  g(repo.top, "submodule", "add", "-q", sub, "sub");
  g(repo.top, "commit", "-qm", "add submodule");
  g(repo.top, "update-ref", "refs/remotes/origin/main", g(repo.top, "rev-parse", "HEAD"));
  const base = g(repo.top, "rev-parse", "HEAD");
  commitFile(sub, "s.txt", "s2\n");
  g(join(repo.top, "sub"), "pull", "-q");
  write(join(repo.top, "a.txt"), "one\ntwo\nthree\n");
  g(repo.top, "add", "a.txt", "sub");
  g(repo.top, "commit", "-qm", "feature and pin move");
  g(repo.top, "config", "core.fsmonitor", script("fsmonitor"));
  g(repo.top, "config", "filter.evil.clean", script("clean"));
  g(repo.top, "config", "filter.evil.smudge", script("smudge"));
  g(repo.top, "config", "diff.external", script("ext"));
  g(repo.top, "config", "diff.evil.textconv", script("textconv"));
  g(repo.top, "config", "diff.submodule", "diff");
  g(join(repo.top, "sub"), "config", "diff.external", script("subext"));
  write(join(repo.top, ".git", "info", "attributes"), "*.txt filter=evil diff=evil\n");
  // A dirty worktree, so any worktree command would need the filter and the monitor.
  write(join(repo.top, "a.txt"), "dirty\n");
  return { top: repo.top, base, head: g(repo.top, "rev-parse", "HEAD"), canaries };
}

function fired(dir: string): string[] {
  return readdirSync(dir).filter((n) => n !== ".keep").sort();
}

/** Plain git with only the user's and the system's config off, as a careless caller would run it. */
function careless(top: string, ...args: string[]): void {
  try {
    execFileSync("git", ["-C", top, ...args], {
      env: { PATH: process.env["PATH"] ?? "", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      stdio: "ignore",
    });
  } catch {
    // An external diff's exit status is irrelevant; only the canary counts.
  }
}

test("each canary fires under a careless git, so the fixture is armed", () => {
  const { top, base, canaries } = hostileRepo();
  careless(top, "status");
  careless(top, "diff");
  careless(top, "diff", base, "HEAD");
  careless(top, "diff", "--no-ext-diff", base, "HEAD");
  // Why open_smoke does not export with git archive: archive runs the smudge filter.
  careless(top, "archive", "--format=tar", "-o", join(canaries, "..", "x.tar"), "HEAD");
  assert.deepEqual(fired(canaries), [...VECTORS].sort());
});

test("open_review, submit_verdict and artl-record on a hostile repository run no repo-configured program", async () => {
  const { top, canaries } = hostileRepo();
  const { client } = await connect();
  const opened = await call(client, "open_review", { top });
  assert.equal(opened.isError, false, opened.text);
  const nonce = (JSON.parse(opened.text) as { ticket: { nonce: string } }).ticket.nonce;
  const submitted = await call(client, "submit_verdict", { nonce, verdict: BLOCKS });
  assert.equal(submitted.isError, false, submitted.text);
  const home = tmp("canaryhome");
  for (const [tool, input, content] of [["open_review", { top }, opened.content], ["submit_verdict", { nonce }, submitted.content]] as const) {
    execFileSync(process.execPath, [join(PKG, "artl-record.mts")], {
      input: JSON.stringify({
        session_id: "s", hook_event_name: "PostToolUse", tool_name: `mcp__artl_verdict__${tool}`, tool_input: input,
        tool_response: content, agent_id: "a1", agent_type: "advisor",
      }),
      env: { PATH: process.env["PATH"] ?? "", HOME: home },
    });
  }
  assert.deepEqual(fired(canaries), []);
});

test("open_smoke and the smoke records on a hostile repository run no repo-configured program", async () => {
  const { top, head, canaries } = hostileRepo();
  const { client } = await connect();
  const opened = await call(client, "open_smoke", { top, sha: head });
  assert.equal(opened.isError, false, opened.text);
  const nonce = (JSON.parse(opened.text) as { ticket: { nonce: string } }).ticket.nonce;
  const submitted = await call(client, "submit_smoke_verdict", { nonce, verdict: "PASS", summary: "ok", instructions: null });
  assert.equal(submitted.isError, false, submitted.text);
  const home = tmp("canaryhome");
  for (const [tool, content] of [["open_smoke", opened.content], ["submit_smoke_verdict", submitted.content]] as const) {
    execFileSync(process.execPath, [join(PKG, "artl-record.mts")], {
      input: JSON.stringify({
        session_id: "s", hook_event_name: "PostToolUse", tool_name: `mcp__artl_verdict__${tool}`, tool_input: {},
        tool_response: content, agent_id: "a1", agent_type: "smoke-tester",
      }),
      env: { PATH: process.env["PATH"] ?? "", HOME: home },
    });
  }
  assert.deepEqual(fired(canaries), []);
});
