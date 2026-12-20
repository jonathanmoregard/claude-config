// node --test tests/ts/commit-status-smoke.test.mts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import type { Client } from "@modelcontextprotocol/client";

import { PASS, SECRET, call, commitFile, connect, g, graftRepo, makeRepo, tmp, write } from "./commit-status-fixtures.mts";

interface SmokeTicket {
  nonce: string; kind: string; top: string; sha: string; base: string; origin_url: string | null; tree_path: string;
  diff_path: string; diff_sha256: string;
}

async function openSmoke(client: Client, top: string, sha: string): Promise<SmokeTicket> {
  const res = await call(client, "open_smoke", { top, sha });
  assert.equal(res.isError, false, res.text);
  return (JSON.parse(res.text) as { ticket: SmokeTicket }).ticket;
}

/** Every exported file as `git ls-tree -r` would list it: mode, blob id, path. */
function exported(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const st = lstatSync(path);
      if (st.isDirectory()) {
        walk(path);
        continue;
      }
      const rel = relative(root, path);
      const content = st.isSymbolicLink() ? readlinkSync(path) : readFileSync(path);
      const mode = st.isSymbolicLink() ? "120000" : st.mode & 0o100 ? "100755" : "100644";
      out.push(`${mode} ${hashBlob(content)}\t${rel}`);
    }
  };
  walk(root);
  return out.sort();
}

/** Git's blob id of these bytes. */
function hashBlob(content: string | Buffer): string {
  const buf = typeof content === "string" ? Buffer.from(content) : content;
  return createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
}

function smokeRepo() {
  const repo = makeRepo(tmp("smoke"));
  write(join(repo.top, "bin", "run.sh"), "#!/bin/sh\necho hi\n");
  g(repo.top, "add", "bin/run.sh");
  g(repo.top, "update-index", "--chmod=+x", "bin/run.sh");
  symlinkSync("bin/run.sh", join(repo.top, "link"));
  write(join(repo.top, "deep", "er", "x.txt"), "x\n");
  g(repo.top, "add", "link", "deep");
  g(repo.top, "commit", "-qm", "smoke subject");
  return { ...repo, head: g(repo.top, "rev-parse", "HEAD") };
}

test("open_smoke exports exactly the commit's tree, with no checkout", async () => {
  const repo = smokeRepo();
  // Worktree noise that must not leak into the export.
  write(join(repo.top, "a.txt"), "dirty\n");
  write(join(repo.top, "untracked.txt"), "u\n");
  const { client, paths } = await connect();
  const ticket = await openSmoke(client, repo.top, repo.head);
  assert.equal(ticket.kind, "smoke");
  assert.equal(ticket.sha, repo.head);
  assert.equal(ticket.base, repo.base);
  assert.equal(ticket.origin_url, "https://github.com/Owner/Repo.git");
  assert.equal(ticket.tree_path, join(paths.root, "smoke", ticket.nonce, "tree"));
  const listed = g(repo.top, "ls-tree", "-r", repo.head).split("\n").map((l) => l.replace(/ blob /, " ")).sort();
  assert.deepEqual(exported(ticket.tree_path), listed);
  assert.match(readFileSync(ticket.diff_path, "utf8"), /bin\/run\.sh/);
});

test("open_smoke takes the commit it is given, not HEAD", async () => {
  const repo = smokeRepo();
  const later = commitFile(repo.top, "later.txt", "later\n");
  const { client } = await connect();
  const ticket = await openSmoke(client, repo.top, repo.head);
  assert.equal(ticket.sha, repo.head);
  assert.notEqual(ticket.sha, later);
  assert.throws(() => lstatSync(join(ticket.tree_path, "later.txt")));
});

test("open_smoke refuses a sha that is not a commit here, a short sha and a non-toplevel", async () => {
  const repo = smokeRepo();
  const { client } = await connect();
  const tree = g(repo.top, "rev-parse", "HEAD^{tree}");
  for (const [top, sha] of [[repo.top, "0".repeat(40)], [repo.top, tree], [repo.top, repo.head.slice(0, 12)],
    [join(repo.top, "bin"), repo.head]]) {
    const res = await call(client, "open_smoke", { top, sha });
    assert.equal(res.isError, true, `${top} ${sha}: ${res.text}`);
  }
});

test("submit_smoke_verdict takes PASS or FAIL once per nonce; FAIL needs instructions", async () => {
  const repo = smokeRepo();
  const { client } = await connect();
  const ticket = await openSmoke(client, repo.top, repo.head);
  for (const bad of [
    { verdict: "FAIL", summary: "crashes", instructions: null },
    { verdict: "FAIL", summary: "crashes", instructions: "" },
    { verdict: "MAYBE", summary: "s", instructions: null },
    { verdict: "PASS", summary: "s".repeat(141), instructions: null },
    { verdict: "PASS", summary: "", instructions: null },
  ]) {
    const res = await call(client, "submit_smoke_verdict", { nonce: ticket.nonce, ...bad });
    assert.equal(res.isError, true, JSON.stringify(bad));
  }
  const verdict = { verdict: "FAIL", summary: "service crashes on start", instructions: "fix the unit's ExecStart path" };
  const ok = await call(client, "submit_smoke_verdict", { nonce: ticket.nonce, ...verdict });
  assert.equal(ok.isError, false, ok.text);
  assert.deepEqual(JSON.parse(ok.text), { accepted: true, ticket, verdict });
  const again = await call(client, "submit_smoke_verdict", { nonce: ticket.nonce, ...verdict });
  assert.equal(again.isError, true);
});

test("a review nonce and a smoke nonce are not interchangeable", async () => {
  const repo = smokeRepo();
  const { client } = await connect();
  const smoke = await openSmoke(client, repo.top, repo.head);
  const review = JSON.parse((await call(client, "open_review", { top: repo.top })).text) as { ticket: { nonce: string } };
  assert.equal((await call(client, "submit_verdict", { nonce: smoke.nonce, verdict: PASS })).isError, true);
  assert.equal((await call(client, "submit_smoke_verdict", {
    nonce: review.ticket.nonce, verdict: "PASS", summary: "ok", instructions: null,
  })).isError, true);
});

test("a failing export's git stderr never reaches the tool result", async () => {
  const repo = graftRepo(tmp("graft-smoke"));
  // d/'s tree is the same on both sides, so the diff never opens it, and ls-tree -r fails on it.
  const tree = g(repo.top, "rev-parse", "HEAD:d");
  rmSync(join(repo.meta, "objects", tree.slice(0, 2), tree.slice(2)));
  const { client } = await connect();
  const res = await call(client, "open_smoke", { top: repo.top, sha: repo.head });
  assert.equal(res.isError, true);
  assert.doesNotMatch(res.text, new RegExp(SECRET));
  assert.equal(res.text, `git ls-tree ${repo.head} failed with exit code 1`);
});

test("submit_smoke_verdict removes that nonce's export", async () => {
  const repo = smokeRepo();
  const { client } = await connect();
  const ticket = await openSmoke(client, repo.top, repo.head);
  const other = await openSmoke(client, repo.top, repo.head);
  const res = await call(client, "submit_smoke_verdict", { nonce: ticket.nonce, verdict: "PASS", summary: "ok", instructions: null });
  assert.equal(res.isError, false, res.text);
  assert.equal(existsSync(dirname(ticket.tree_path)), false);
  assert.equal(existsSync(other.tree_path), true);
});

test("open_smoke removes exports and diffs older than 7 days, and keeps newer ones", async () => {
  const repo = smokeRepo();
  const { client, paths } = await connect();
  const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000);
  const sixDaysAgo = new Date(Date.now() - 6 * 86_400_000);
  const stale = join(paths.smoke, "00000000-0000-4000-8000-000000000001");
  const recent = join(paths.smoke, "00000000-0000-4000-8000-000000000002");
  const staleDiff = join(paths.diffs, `${"e".repeat(64)}.diff`);
  for (const [path, when] of [[stale, eightDaysAgo], [recent, sixDaysAgo]] as const) {
    write(join(path, "tree", "f.txt"), "f\n");
    utimesSync(path, when, when);
  }
  write(staleDiff, "old\n");
  utimesSync(staleDiff, eightDaysAgo, eightDaysAgo);
  const ticket = await openSmoke(client, repo.top, repo.head);
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(staleDiff), false);
  assert.equal(existsSync(recent), true);
  assert.equal(existsSync(ticket.tree_path), true);
  assert.equal(existsSync(ticket.diff_path), true);
});
