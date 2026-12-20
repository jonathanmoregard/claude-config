// node --test tests/ts/commit-status-server.test.mts
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  BLOCKS, PASS, SECRET, call, commitFile, connect, finding, g, graftRepo, makeRepo, PKG, tmp, write,
} from "./commit-status-fixtures.mts";

interface Ticket {
  nonce: string; top: string; sha: string; base: string; diff_sha256: string; diff_path: string; diff_bytes: number;
  oversize: boolean; origin_url: string | null;
}

async function open(client: Client, top: string): Promise<{ ticket: Ticket; summary?: string }> {
  const res = await call(client, "open_review", { top });
  assert.equal(res.isError, false, res.text);
  return JSON.parse(res.text) as { ticket: Ticket; summary?: string };
}

test("open_review tickets HEAD against its merge-base with origin's default branch", async () => {
  const repo = makeRepo(tmp("ticket"));
  const { client, paths } = await connect();
  const { ticket, summary } = await open(client, repo.top);
  assert.equal(ticket.sha, repo.head);
  assert.equal(ticket.base, repo.base);
  assert.equal(ticket.top, repo.top);
  assert.equal(ticket.oversize, false);
  assert.equal(ticket.origin_url, "https://github.com/Owner/Repo.git");
  assert.equal(summary, undefined);
  const bytes = readFileSync(ticket.diff_path);
  assert.equal(ticket.diff_path, join(paths.diffs, `${ticket.diff_sha256}.diff`));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), ticket.diff_sha256);
  assert.equal(ticket.diff_bytes, bytes.length);
  assert.match(bytes.toString("utf8"), /^\+two$/m);
  assert.equal(statSync(ticket.diff_path).mode & 0o777, 0o444);
});

test("each open_review gets its own nonce", async () => {
  const repo = makeRepo(tmp("nonce"));
  const { client } = await connect();
  const a = await open(client, repo.top);
  const b = await open(client, repo.top);
  assert.notEqual(a.ticket.nonce, b.ticket.nonce);
  assert.equal(a.ticket.diff_sha256, b.ticket.diff_sha256);
});

test("the base falls back from origin/HEAD to origin/main to origin/master", async () => {
  const repo = makeRepo(tmp("master"), { defaultRef: "refs/remotes/origin/master" });
  const { client } = await connect();
  assert.equal((await open(client, repo.top)).ticket.base, repo.base);
  const other = commitFile(repo.top, "b.txt", "b\n");
  g(repo.top, "update-ref", "refs/remotes/origin/HEAD", other);
  // origin/HEAD wins over origin/master: HEAD is now its own merge-base.
  assert.equal((await open(client, repo.top)).ticket.base, other);
});

test("no default branch to measure against is a refusal", async () => {
  const repo = makeRepo(tmp("nobase"));
  g(repo.top, "update-ref", "-d", "refs/remotes/origin/main");
  const { client } = await connect();
  const res = await call(client, "open_review", { top: repo.top });
  assert.equal(res.isError, true);
});

test("a path that is not a worktree top is refused", async () => {
  const repo = makeRepo(tmp("top"));
  write(join(repo.top, "sub", "f.txt"), "x\n");
  const { client } = await connect();
  for (const top of [join(repo.top, "sub"), tmp("plain"), "relative/path"]) {
    const res = await call(client, "open_review", { top });
    assert.equal(res.isError, true, `${top}: ${res.text}`);
  }
});

test("a dirty worktree changes neither the diff nor its hash", async () => {
  const repo = makeRepo(tmp("dirty"));
  const { client } = await connect();
  const clean = await open(client, repo.top);
  write(join(repo.top, "a.txt"), "edited in the worktree\n");
  write(join(repo.top, "untracked.txt"), "new\n");
  write(join(repo.top, "staged.txt"), "staged\n");
  g(repo.top, "add", "staged.txt");
  const dirty = await open(client, repo.top);
  assert.equal(dirty.ticket.diff_sha256, clean.ticket.diff_sha256);
  assert.equal(dirty.ticket.sha, clean.ticket.sha);
});

test("an uncommitted .gitattributes changes neither the diff nor the --stat summary", async () => {
  const repo = makeRepo(tmp("attrs"));
  commitFile(repo.top, "big.txt", "y\n".repeat(110_000));
  const { client } = await connect();
  const clean = await open(client, repo.top);
  write(join(repo.top, ".gitattributes"), "* -diff\n");
  const dirty = await open(client, repo.top);
  assert.doesNotMatch(readFileSync(dirty.ticket.diff_path, "utf8"), /^Binary files/m);
  assert.equal(dirty.ticket.diff_sha256, clean.ticket.diff_sha256);
  assert.equal(dirty.summary, clean.summary);
});

test("a submodule pin whose commits are missing locally is refused", async () => {
  const root = tmp("submissing");
  const sub = join(root, "sub-origin");
  g(root, "init", "-q", sub);
  commitFile(sub, "s.txt", "s\n");
  const repo = makeRepo(root);
  g(repo.top, "submodule", "add", "-q", sub, "sub");
  g(repo.top, "commit", "-qm", "add submodule");
  g(repo.top, "update-ref", "refs/remotes/origin/main", g(repo.top, "rev-parse", "HEAD"));
  // Move the pin to a commit the local submodule clone has never seen.
  g(repo.top, "update-index", "--cacheinfo", `160000,${"ab".repeat(20)},sub`);
  g(repo.top, "commit", "-qm", "bump pin");
  const { client } = await connect();
  const res = await call(client, "open_review", { top: repo.top });
  assert.equal(res.isError, true);
  assert.match(res.text, /submodule/);
});

test("an oversize diff is flagged and summarised with --stat, and still written in full", async () => {
  const repo = makeRepo(tmp("oversize"));
  commitFile(repo.top, "big.txt", "x".repeat(99) + "\n".repeat(1) + "y\n".repeat(110_000));
  const { client } = await connect();
  const { ticket, summary } = await open(client, repo.top);
  assert.equal(ticket.oversize, true);
  assert.match(summary ?? "", /big\.txt/);
  assert.ok(readFileSync(ticket.diff_path).length > 200_000);
});

test("a failing git's stderr never reaches the tool result: a crafted repository cannot read a file out", async () => {
  const repo = graftRepo(tmp("graft"));
  // A missing diff.orderFile makes the diff itself fail, after git printed the graft line.
  g(repo.meta, "config", "--file", join(repo.meta, "config"), "diff.orderFile", "/missing");
  const { client } = await connect();
  const res = await call(client, "open_review", { top: repo.top });
  assert.equal(res.isError, true);
  assert.doesNotMatch(res.text, new RegExp(SECRET));
  assert.equal(res.text, `git diff ${repo.base.slice(0, 12)}..${repo.head.slice(0, 12)} failed in ${repo.top} with exit code 128`);
});

test("open_review removes diffs older than 7 days, and keeps newer ones", async () => {
  const repo = makeRepo(tmp("prune"));
  const { client, paths } = await connect();
  const stale = join(paths.diffs, `${"e".repeat(64)}.diff`);
  const recent = join(paths.diffs, `${"f".repeat(64)}.diff`);
  for (const [path, days] of [[stale, 8], [recent, 6]] as const) {
    write(path, "old\n");
    const when = new Date(Date.now() - days * 86_400_000);
    utimesSync(path, when, when);
  }
  const { ticket } = await open(client, repo.top);
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(recent), true);
  assert.equal(existsSync(ticket.diff_path), true);
});

async function opened(): Promise<{ client: Client; ticket: Ticket }> {
  const repo = makeRepo(tmp("submit"));
  const { client } = await connect();
  return { client, ticket: (await open(client, repo.top)).ticket };
}

test("submit_verdict accepts a coherent verdict once and returns its ticket", async () => {
  const { client, ticket } = await opened();
  const res = await call(client, "submit_verdict", { nonce: ticket.nonce, verdict: BLOCKS });
  assert.equal(res.isError, false, res.text);
  const body = JSON.parse(res.text) as { accepted: boolean; ticket: Ticket; verdict: unknown };
  assert.equal(body.accepted, true);
  assert.deepEqual(body.ticket, ticket);
  assert.deepEqual(body.verdict, BLOCKS);
  const again = await call(client, "submit_verdict", { nonce: ticket.nonce, verdict: BLOCKS });
  assert.equal(again.isError, true);
});

test("a verdict after HEAD moved is refused, so the advisor reopens on the new commit", async () => {
  const repo = makeRepo(tmp("moved"));
  const { client } = await connect();
  const { ticket } = await open(client, repo.top);
  commitFile(repo.top, "later.txt", "later\n");
  const res = await call(client, "submit_verdict", { nonce: ticket.nonce, verdict: PASS });
  assert.equal(res.isError, true);
  assert.match(res.text, /HEAD moved/);
});

test("an unknown nonce is refused", async () => {
  const { client } = await opened();
  const res = await call(client, "submit_verdict", { nonce: "00000000-0000-4000-8000-000000000000", verdict: PASS });
  assert.equal(res.isError, true);
});

test("schema violations and incoherent verdicts are refused, and the nonce stays usable", async () => {
  const { client, ticket } = await opened();
  const bad: unknown[] = [
    { verdict: "MAYBE", verdict_reason: "", findings: [] },
    { verdict: "PASS", findings: [] },
    { ...PASS, extra: 1 },
    { verdict: "PASS", verdict_reason: "", findings: [{ ...finding("LOW"), rationale: "r".repeat(241) }] },
    { verdict: "PASS", verdict_reason: "", findings: [finding("LOW")] },
    { verdict: "BLOCKS", verdict_reason: "x", findings: [] },
    { verdict: "BLOCKS", verdict_reason: "x", findings: [finding("MEDIUM")] },
    { verdict: "PASS_WITH_FIXES", verdict_reason: "x", findings: [] },
    { verdict: "PASS_WITH_FIXES", verdict_reason: "x", findings: [finding("LOW"), finding("HIGH")] },
  ];
  for (const verdict of bad) {
    const res = await call(client, "submit_verdict", { nonce: ticket.nonce, verdict });
    assert.equal(res.isError, true, JSON.stringify(verdict));
  }
  const ok = await call(client, "submit_verdict", {
    nonce: ticket.nonce, verdict: { verdict: "PASS_WITH_FIXES", verdict_reason: "x", findings: [finding("MEDIUM")] },
  });
  assert.equal(ok.isError, false, ok.text);
});

test("run directly, the server serves its four tools over stdio", async () => {
  const home = tmp("stdio");
  writeFileSync(join(home, "marker"), "");
  const client = new Client({ name: "smoke", version: "1.0.0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(PKG, "server.mts")], env: { PATH: process.env["PATH"] ?? "", HOME: home },
  }));
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["open_review", "open_smoke", "submit_smoke_verdict", "submit_verdict"]);
  } finally {
    await client.close();
  }
});
