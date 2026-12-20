// node --test tests/ts/commit-status-flush.test.mts
// The flush against a fake Octokit, injected: it records each
// createCommitStatus call and answers or throws as each test scripts it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { flush, type StatusClient, type StatusParams } from "../../runtime/mcps/commit-status/lib/publish.mts";
import { statePaths, type StatePaths } from "../../runtime/mcps/commit-status/lib/paths.mts";
import { desired } from "../../runtime/mcps/commit-status/lib/status.mts";
import { parseGithubRemote } from "../../runtime/mcps/commit-status/lib/remote.mts";
import { PKG, tmp } from "./commit-status-fixtures.mts";

const NOW = new Date("2026-12-20T12:00:00.000Z");
const SHA = "a".repeat(40);
const BASE = "b".repeat(40);
const DIFF = "d".repeat(64);
const URL_A = "git@github.com:Owner/Repo.git";
const URL_B = "https://github.com/other/repo";

type Answer = number | Error | { status: number; message: string };

class FakeOctokit implements StatusClient {
  readonly calls: StatusParams[] = [];
  private readonly answer: (p: StatusParams, n: number) => Answer;
  private readonly delayMs: number;
  constructor(answer: (p: StatusParams, n: number) => Answer = () => 201, delayMs = 0) {
    this.answer = answer;
    this.delayMs = delayMs;
  }
  readonly rest = {
    repos: {
      createCommitStatus: async (p: StatusParams): Promise<{ status: number }> => {
        this.calls.push(p);
        if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
        const a = this.answer(p, this.calls.length);
        if (typeof a === "number" && a < 300) return { status: a };
        // Octokit throws a RequestError carrying the HTTP status; a network failure carries none.
        throw a instanceof Error ? a : Object.assign(new Error(typeof a === "number" ? `HTTP ${a}` : a.message), {
          status: typeof a === "number" ? a : a.status,
        });
      },
    },
  };
}

function home(): StatePaths {
  return statePaths(tmp("flush"));
}

function line(path: string, rec: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(rec)}\n`);
}

interface Rev { url?: string; sha?: string; agent?: string; nonce?: string; ts?: string }

function started(paths: StatePaths, r: Rev = {}): void {
  line(paths.artl, {
    v: 1, kind: "started", ts: r.ts ?? NOW.toISOString(), session_id: "s", agent_id: r.agent ?? "adv1",
    origin_url: r.url ?? URL_A, top: "/r", sha: r.sha ?? SHA, base: BASE, diff_sha256: DIFF, nonce: r.nonce ?? "n1",
  });
}

function verdict(paths: StatePaths, v: "PASS" | "PASS_WITH_FIXES" | "BLOCKS", blocking: number, r: Rev = {}): void {
  line(paths.artl, {
    v: 1, kind: "verdict", ts: r.ts ?? NOW.toISOString(), session_id: "s", agent_id: r.agent ?? "adv1",
    origin_url: r.url ?? URL_A, top: "/r", sha: r.sha ?? SHA, base: BASE, diff_sha256: DIFF, nonce: r.nonce ?? "n1",
    verdict: v, n_blocking: blocking,
  });
}

function review(paths: StatePaths, v: "PASS" | "PASS_WITH_FIXES" | "BLOCKS", blocking: number, r: Rev = {}): void {
  started(paths, r);
  verdict(paths, v, blocking, r);
}

const states = (fake: FakeOctokit) => fake.calls.map((c) => [c.owner, c.repo, c.sha, c.context, c.state]);

test("a passing review posts success once, with its fingerprint", async () => {
  const paths = home();
  review(paths, "PASS", 0);
  const fake = new FakeOctokit();
  await flush({ paths, now: NOW, client: fake });
  assert.deepEqual(fake.calls, [{
    owner: "owner", repo: "repo", sha: SHA, context: "artl/claude-advisor", state: "success",
    description: "PASS · 0 blocking · 1 reviews · diff dddddddd",
  }]);
  await flush({ paths, now: NOW, client: fake });
  assert.equal(fake.calls.length, 1);
});

test("a blocking review posts failure", async () => {
  const paths = home();
  review(paths, "BLOCKS", 2);
  const fake = new FakeOctokit();
  await flush({ paths, now: NOW, client: fake });
  assert.deepEqual(fake.calls.map((c) => [c.state, c.description]), [["failure", "BLOCKS · 2 blocking · 1 reviews · diff dddddddd"]]);
});

test("a started review with no verdict posts pending", async () => {
  const paths = home();
  started(paths);
  const fake = new FakeOctokit();
  await flush({ paths, now: NOW, client: fake });
  assert.deepEqual(states(fake), [["owner", "repo", SHA, "artl/claude-advisor", "pending"]]);
});

test("BLOCKS then PASS on the same commit stays failure", async () => {
  const paths = home();
  review(paths, "BLOCKS", 1, { nonce: "n1" });
  review(paths, "PASS", 0, { nonce: "n2", agent: "adv2" });
  const fake = new FakeOctokit();
  await flush({ paths, now: NOW, client: fake });
  assert.deepEqual(fake.calls.map((c) => [c.state, c.description]), [["failure", "BLOCKS · 1 blocking · 2 reviews · diff dddddddd"]]);
});

test("a verdict counts only with a started record of the same nonce and agent", async () => {
  const paths = home();
  // The parent opened the review and handed the nonce on: the verdict is not counted.
  started(paths, { agent: "parent-opened" });
  verdict(paths, "PASS", 0, { agent: "adv1" });
  // A verdict with no started record at all yields nothing for its commit.
  verdict(paths, "PASS", 0, { sha: "c".repeat(40), nonce: "n9" });
  const fake = new FakeOctokit();
  await flush({ paths, now: NOW, client: fake });
  assert.deepEqual(states(fake), [["owner", "repo", SHA, "artl/claude-advisor", "pending"]]);
});

test("a commit not on GitHub yet (422 No commit found) is retried and then posted once", async () => {
  const paths = home();
  review(paths, "PASS", 0);
  const fake = new FakeOctokit((_p, n) => (n === 1 ? { status: 422, message: "No commit found for SHA: aaaa" } : 201));
  await flush({ paths, now: NOW, client: fake });
  await flush({ paths, now: NOW, client: fake });
  await flush({ paths, now: NOW, client: fake });
  assert.equal(fake.calls.length, 2);
});

test("auth, rate-limit, server and network failures are kept for a later flush", async () => {
  for (const first of [401, 403, 429, 502, new Error("ECONNRESET")] as Answer[]) {
    const paths = home();
    review(paths, "PASS", 0);
    const fake = new FakeOctokit((_p, n) => (n === 1 ? first : 201));
    await flush({ paths, now: NOW, client: fake });
    await flush({ paths, now: NOW, client: fake });
    await flush({ paths, now: NOW, client: fake });
    assert.equal(fake.calls.length, 2, String(first));
  }
});

test("each retried status logs its key and the outcome, so a bad token does not fail silently", async () => {
  for (const [first, detail] of [[401, "HTTP 401"], [403, "HTTP 403"], [new Error("ECONNRESET"), "ECONNRESET"]] as [Answer, string][]) {
    const paths = home();
    review(paths, "PASS", 0);
    await flush({ paths, now: NOW, client: new FakeOctokit(() => first) });
    assert.equal(readFileSync(paths.flushLog, "utf8"),
      `${NOW.toISOString()} retry github.com/owner/repo@${SHA}#artl/claude-advisor: ${detail}\n`);
  }
});

test("other 4xx answers and other 422s are dropped and logged, until the status itself changes", async () => {
  for (const first of [404, { status: 422, message: "Validation Failed: description is too long" }] as Answer[]) {
    const paths = home();
    started(paths, { nonce: "n1" });
    const fake = new FakeOctokit((_p, n) => (n === 1 ? first : 201));
    await flush({ paths, now: NOW, client: fake });
    await flush({ paths, now: NOW, client: fake });
    assert.equal(fake.calls.length, 1);
    assert.match(readFileSync(paths.flushLog, "utf8"), /dropped .*owner\/repo@a{40}#artl\/claude-advisor/);
    verdict(paths, "PASS", 0, { nonce: "n1" });
    await flush({ paths, now: NOW, client: fake });
    assert.deepEqual(fake.calls.map((c) => c.state), ["pending", "success"]);
  }
});

test("records older than 7 days are ignored", async () => {
  const paths = home();
  const old = new Date(NOW.getTime() - 8 * 86_400_000).toISOString();
  review(paths, "BLOCKS", 1, { ts: old });
  const fake = new FakeOctokit();
  await flush({ paths, now: NOW, client: fake });
  assert.deepEqual(fake.calls, []);
});

test("the 7-day window holds per commit: an aged-out BLOCKS still outweighs a recent PASS", async () => {
  const paths = home();
  const old = new Date(NOW.getTime() - 8 * 86_400_000).toISOString();
  const recent = new Date(NOW.getTime() - 1 * 86_400_000).toISOString();
  review(paths, "BLOCKS", 1, { ts: old, nonce: "n1" });
  review(paths, "PASS", 0, { ts: recent, nonce: "n2", agent: "adv2" });
  smoke(paths, "FAIL", { ts: old, nonce: "s1", summary: "service crashes on start" });
  smoke(paths, "PASS", { ts: recent, nonce: "s2", agent: "smk2", summary: "all good" });
  const fake = new FakeOctokit();
  await flush({ paths, now: NOW, client: fake });
  assert.deepEqual(fake.calls.map((c) => [c.context, c.state]).sort(), [
    ["artl/claude-advisor", "failure"], ["smoke/feature-vm", "failure"],
  ]);
});

test("the 7-day window spans both contexts: a recent smoke keeps an aged-out review of the same commit", async () => {
  const paths = home();
  const old = new Date(NOW.getTime() - 8 * 86_400_000).toISOString();
  review(paths, "BLOCKS", 1, { ts: old });
  smoke(paths, "PASS", { ts: NOW.toISOString(), summary: "all good" });
  const fake = new FakeOctokit();
  await flush({ paths, now: NOW, client: fake });
  assert.deepEqual(fake.calls.map((c) => [c.context, c.state]).sort(), [
    ["artl/claude-advisor", "failure"], ["smoke/feature-vm", "success"],
  ]);
});

test("a commit whose records all aged out leaves published.json and posts nothing", async () => {
  const paths = home();
  review(paths, "PASS", 0);
  const fake = new FakeOctokit();
  await flush({ paths, now: NOW, client: fake });
  const later = new Date(NOW.getTime() + 8 * 86_400_000);
  await flush({ paths, now: later, client: fake });
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(paths.published, "utf8")), {});
});

test("two flushes at once post each status once", async () => {
  const paths = home();
  review(paths, "PASS", 0);
  review(paths, "BLOCKS", 1, { sha: "c".repeat(40), nonce: "n2" });
  const fake = new FakeOctokit(() => 201, 50);
  await Promise.all([flush({ paths, now: NOW, client: fake }), flush({ paths, now: NOW, client: fake })]);
  assert.equal(fake.calls.length, 2);
});

test("two repositories with the same commit get separate statuses", async () => {
  const paths = home();
  review(paths, "PASS", 0, { url: URL_A, nonce: "n1" });
  review(paths, "BLOCKS", 1, { url: URL_B, nonce: "n2" });
  const fake = new FakeOctokit();
  await flush({ paths, now: NOW, client: fake });
  assert.deepEqual(states(fake).sort(), [
    ["other", "repo", SHA, "artl/claude-advisor", "failure"],
    ["owner", "repo", SHA, "artl/claude-advisor", "success"],
  ]);
});

test("a remote that is not GitHub is ignored", async () => {
  const paths = home();
  review(paths, "PASS", 0, { url: "https://gitlab.com/o/r.git" });
  review(paths, "PASS", 0, { url: "/srv/git/r.git", nonce: "n2" });
  const fake = new FakeOctokit();
  await flush({ paths, now: NOW, client: fake });
  assert.deepEqual(fake.calls, []);
});

function smoke(paths: StatePaths, v: "PASS" | "FAIL" | null, r: Rev & { summary?: string } = {}): void {
  const fields = {
    ts: r.ts ?? NOW.toISOString(), session_id: "s", agent_id: r.agent ?? "smk1", origin_url: r.url ?? URL_A, top: "/r",
    sha: r.sha ?? SHA, base: BASE, diff_sha256: DIFF, nonce: r.nonce ?? "s1",
  };
  line(paths.artl, { v: 1, kind: "smoke_started", ...fields });
  if (v) line(paths.artl, { v: 1, kind: "smoke_verdict", ...fields, verdict: v, summary: r.summary ?? `smoke ${v}` });
}

test("smoke verdicts: any FAIL is a sticky failure, else a PASS is success, described by the summary", async () => {
  const paths = home();
  smoke(paths, "PASS", { nonce: "s1", summary: "booted, CLI answers" });
  smoke(paths, "FAIL", { nonce: "s2", agent: "smk2", summary: "service crashes on start" });
  smoke(paths, "PASS", { nonce: "s3", sha: "c".repeat(40), summary: "all good" });
  // No verdict yet, and a verdict whose nonce another agent opened: neither posts anything.
  smoke(paths, null, { nonce: "s4", sha: "e".repeat(40) });
  smoke(paths, null, { nonce: "s5", sha: "f".repeat(40), agent: "parent" });
  line(paths.artl, { v: 1, kind: "smoke_verdict", ts: NOW.toISOString(), session_id: "s", agent_id: "smk1", origin_url: URL_A,
    top: "/r", sha: "f".repeat(40), base: BASE, diff_sha256: DIFF, nonce: "s5", verdict: "PASS", summary: "x" });
  const fake = new FakeOctokit();
  await flush({ paths, now: NOW, client: fake });
  assert.deepEqual(fake.calls.map((c) => [c.sha, c.context, c.state, c.description]).sort(), [
    [SHA, "smoke/feature-vm", "failure", "service crashes on start"],
    ["c".repeat(40), "smoke/feature-vm", "success", "all good"],
  ]);
});

test("descriptions are cut to GitHub's 140 characters", () => {
  assert.equal(desired({ owner: "o", name: "r" }, SHA, "c", "success", "x".repeat(300)).description.length, 140);
});

test("with no publisher token the flush posts nothing and logs what is pending", () => {
  const root = tmp("notoken");
  const paths = statePaths(root);
  review(paths, "PASS", 0);
  const out = execFileSync(process.execPath, [join(PKG, "status-flush.mts")], {
    input: "{}", encoding: "utf8",
    env: { PATH: process.env["PATH"] ?? "", HOME: root, COMMIT_STATUS_TOKEN_FILE: join(root, "absent-token") },
  });
  assert.equal(out, "");
  assert.match(readFileSync(paths.flushLog, "utf8"), /^\S+ no publisher token; 1 statuses pending\n$/);
  const published = JSON.parse(readFileSync(paths.published, "utf8")) as Record<string, { posted_at: string | null }>;
  assert.deepEqual(Object.values(published).map((e) => e.posted_at), [null]);
  assert.equal(existsSync(`${paths.published}.lock`), false);
});

test("an unreadable token file is logged as such, by path and error code, and nothing is posted", () => {
  const root = tmp("eacces");
  const paths = statePaths(root);
  review(paths, "PASS", 0);
  const token = join(root, "token");
  writeFileSync(token, "ghp_secret\n", { mode: 0o000 });
  const out = execFileSync(process.execPath, [join(PKG, "status-flush.mts")], {
    input: "{}", encoding: "utf8",
    env: { PATH: process.env["PATH"] ?? "", HOME: root, COMMIT_STATUS_TOKEN_FILE: token },
  });
  assert.equal(out, "");
  const log = readFileSync(paths.flushLog, "utf8");
  assert.match(log, new RegExp(`^\\S+ cannot read publisher token ${token}: EACCES$`, "m"));
  assert.doesNotMatch(log, /ghp_secret/);
});

test("origin URLs normalise to one lower-case owner/name, and only GitHub's", () => {
  const same = ["git@github.com:Owner/Repo.git", "https://github.com/owner/repo", "https://x@github.com/Owner/Repo.git/",
    "ssh://git@github.com/owner/repo.git", "ssh://git@github.com:22/owner/repo.git", "https://github.com:443/owner/repo"];
  assert.deepEqual(same.map(parseGithubRemote), same.map(() => ({ owner: "owner", name: "repo" })));
  for (const other of ["https://gitlab.com/o/r", "https://github.com.evil.example/o/r", "https://github.com/o/r/extra",
    "/srv/git/r.git", "file:///github.com/o/r", "https://github.com:8443/o/r",
    "ssh://git@github.com:2222/o/r", "o/r"]) {
    assert.equal(parseGithubRemote(other), null, other);
  }
});
