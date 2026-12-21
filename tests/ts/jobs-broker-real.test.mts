// node --test 'tests/ts/jobs-broker*.test.mts'
//
// Real units: the sandbox a job actually gets, measured by running jobs under
// the user manager and srt. Skipped without either (a CI runner has a user
// manager but no srt and no session settings), and inside a sandbox with no
// user bus.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, test } from "node:test";

import type { Client } from "@modelcontextprotocol/client";

import { connectWith, textOf } from "./_lib/mcp.mts";

const SERVER = join(import.meta.dirname, "../../runtime/mcps/jobs-broker/server.mts");
const SYS = "/run/current-system/sw/bin";
const home = userInfo().homedir;

function why(): string | false {
  const probe = spawnSync("systemctl", ["--user", "show", "--property=Version"], { encoding: "utf8" });
  if (probe.status !== 0 || probe.stdout.trim() === "Version=") return "no systemd user manager";
  try {
    accessSync(`${SYS}/srt`, constants.X_OK);
  } catch {
    return `no sandbox-runtime at ${SYS}/srt`;
  }
  return existsSync(join(home, ".claude/settings.json")) ? false : "no ~/.claude/settings.json to take the session sandbox from";
}

const skip = why();

describe("real units", { skip }, () => {
  let dir: string;
  let repo: string;
  let slug: string;
  let client: Client | undefined;
  const unit = (): string => `claude-job-${slug}`;
  const record = (): string => join(home, ".local/state/claude-unit-failures", `${unit()}.json`);
  const git = (cwd: string, ...args: string[]): string => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };

  /** A broker for this test's session: the live user sandbox plus these settings, no managed settings. */
  async function broker(settings: object = {}, filesystem: object = {}, bin = SYS): Promise<Client> {
    const live = JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8")).sandbox;
    const configDir = join(dir, "config");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "settings.json"), JSON.stringify({ sandbox: { ...live, filesystem: { ...live.filesystem, ...filesystem } }, ...settings }));
    client = await connectWith(SERVER, { home, user: userInfo().username, bin, managedDir: join(dir, "no-managed"), project: join(dir, "session"), configDir, startTimeoutSec: 120 });
    return client;
  }
  async function call(name: string, args: Record<string, unknown>): Promise<string> {
    const res = await client!.callTool({ name, arguments: args });
    assert.equal(res.isError, undefined, textOf(res));
    return textOf(res);
  }
  async function runJob(script: string, at = repo): Promise<string> {
    await call("start", { repo: at, argv: ["sh", "-c", script], slug, max_runtime_sec: 120 });
    return `${await call("status", { slug, wait_sec: 60 })}\n${await call("log", { slug })}`;
  }

  beforeEach(() => {
    mkdirSync(join(home, "worktrees"), { recursive: true });
    dir = mkdtempSync(join(home, "worktrees", ".jobs-broker-test-"));
    repo = join(dir, "repo");
    mkdirSync(repo);
    mkdirSync(join(dir, "session"));
    writeFileSync(join(dir, "canary"), "CANARY-OUTSIDE-REPO\n");
    slug = `test-${process.pid}-${Date.now().toString(36)}`;
    git(repo, "init", "-q");
  });

  afterEach(async () => {
    await client?.close();
    client = undefined;
    spawnSync("systemctl", ["--user", "stop", `${unit()}.service`]);
    spawnSync("systemctl", ["--user", "reset-failed", `${unit()}.service`]);
    const state = join(home, ".local/state/claude-jobs");
    for (const f of readdirSync(state).filter((f) => f.startsWith(`${unit()}.`))) rmSync(join(state, f));
    rmSync(record(), { force: true });
    spawnSync("chmod", ["-R", "u+rwx", dir]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a job writes its repo, sees nothing outside it, and its log ends MARKER_OK", async () => {
    await broker();
    const out = await runJob(`echo printed; echo made > out.txt; cat ${dir}/canary; echo x > ${dir}/outside; ` +
      `test -e /run/user/${process.getuid?.()} && echo RUNTIME-DIR-VISIBLE; exit 0`);
    assert.match(out, /result=success status=0/);
    assert.match(out, /\nprinted\n/);
    assert.match(out, /\nMARKER_OK$/);
    assert.equal(readFileSync(join(repo, "out.txt"), "utf8"), "made\n");
    assert.doesNotMatch(out, /CANARY-OUTSIDE-REPO|RUNTIME-DIR-VISIBLE/);
    assert.equal(existsSync(join(dir, "outside")), false);
  });

  test("a failure ends MARKER_FAILED rc=N and is recorded", async () => {
    await broker();
    const out = await runJob("exit 3");
    assert.match(out, /result=exit-code status=3/);
    assert.match(out, /MARKER_FAILED rc=3$/);
    for (let i = 0; i < 50 && !existsSync(record()); i++) await sleep(200);
    assert.equal(JSON.parse(readFileSync(record(), "utf8")).exit_status, "3");
  });

  test("a repo swapped for a symlink after the check is not run in", async () => {
    const secret = mkdtempSync(join(home, ".local/state", "jobs-broker-test-secret-"));
    try {
      writeFileSync(join(secret, "f"), "SECRET-CANARY\n");
      const bin = join(dir, "bin");
      mkdirSync(bin);
      symlinkSync(join(import.meta.dirname, "jobs-broker-fixtures/swap-systemd-run.sh"), join(bin, "systemd-run"));
      for (const t of ["systemctl", "flock"]) symlinkSync(`${SYS}/${t}`, join(bin, t));
      writeFileSync(join(bin, "swap.txt"), `${repo}\n${secret}\n`);
      await broker({}, {}, bin);
      const out = await runJob("cat f; exit 0");
      assert.doesNotMatch(out, /SECRET-CANARY/);
      assert.match(out, /is not the directory that was checked; not run\nMARKER_FAILED rc=125$/);
    } finally {
      rmSync(secret, { recursive: true, force: true });
    }
  });

  test("a job gets the write denies a session has in its repo", async () => {
    mkdirSync(join(repo, ".claude"));
    const before = readFileSync(join(repo, ".git/config"), "utf8");
    const planted = [".git/hooks/x", ".claude/settings.json", ".claude/settings.local.json", ".claude/skills/x", ".claude/hooks/x", ".mcp.json", ".bashrc"];
    await broker();
    const out = await runJob(`${planted.map((p) => `mkdir -p $(dirname ${p}); echo planted > ${p}; `).join("")}` +
      "echo '[core]' >> .git/config; mv .git g2; echo kept > normal.txt; exit 0");
    assert.match(out, /MARKER_OK$/);
    assert.equal(readFileSync(join(repo, "normal.txt"), "utf8"), "kept\n");
    for (const p of planted) assert.equal(existsSync(join(repo, p)), false, `${p}\n${out}`);
    assert.equal(readFileSync(join(repo, ".git/config"), "utf8"), before);
    assert.equal(existsSync(join(repo, "g2")), false);
  });

  test("a job cannot read what a read deny rule or the sandbox's denyRead names", async () => {
    writeFileSync(join(repo, "rel.txt"), "CANARY-REL-RULE\n");
    writeFileSync(join(repo, "abs.txt"), "CANARY-ABS-RULE\n");
    mkdirSync(join(repo, "denied"));
    writeFileSync(join(repo, "denied/f"), "CANARY-DENIED-READ\n");
    writeFileSync(join(repo, "allowed"), "CANARY-ALLOWED-READ\n");
    await broker({ permissions: { deny: ["Read(rel.txt)", `Read(/${repo}/abs.txt)`] } }, { denyRead: [join(repo, "denied")] });
    const out = await runJob("cat rel.txt; cat abs.txt; cat denied/f; cat allowed; exit 0");
    assert.match(out, /CANARY-ALLOWED-READ/);
    assert.doesNotMatch(out, /CANARY-REL-RULE|CANARY-ABS-RULE|CANARY-DENIED-READ/);
  });

  test("git works in a worktree, whose main repo stays unwritable", async () => {
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    const wt = join(dir, "wt");
    git(repo, "worktree", "add", "-q", wt);
    writeFileSync(join(wt, "f"), "a\n");
    git(wt, "add", "f");
    git(wt, "commit", "-q", "-m", "base");
    const hooks = readdirSync(join(repo, ".git/hooks")).sort();
    await broker();
    const out = await runJob(`echo b >> f && git status --short && git diff --stat; echo planted > ${repo}/.git/hooks/post-checkout; exit 0`, wt);
    assert.match(out, / M f/);
    assert.match(out, /1 file changed/);
    assert.match(out, /MARKER_OK$/);
    assert.deepEqual(readdirSync(join(repo, ".git/hooks")).sort(), hooks);
  });

  test("stop ends a running job without a failure record", async () => {
    await broker();
    await call("start", { repo, argv: ["sleep", "300"], slug });
    await sleep(3000);
    assert.match(await call("stop", { slug }), /stopped and unloaded/);
    assert.match(await call("status", { slug }), /no job/);
    assert.equal(existsSync(record()), false);
  });
});
