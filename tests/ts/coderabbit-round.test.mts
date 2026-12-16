// node --test tests/ts/coderabbit-round.test.mts
//
// coderabbit-round.mts against a real git fixture (a bare origin and a work
// clone) and an in-memory GitHub: GitHub is the one dependency faked here.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import type { Report, Thread } from "../../runtime/scripts/coderabbit-pr-read.mts";
import { Incomplete, keyOf, text } from "../../runtime/scripts/coderabbit-pr-read.mts";
import {
  applyRound, makePlan, parseVerdicts, RoundError, sameRepo, severityOf, stateDir,
  type BodyVerdict, type Gh, type RoundPlan, type Verdicts,
} from "../../runtime/scripts/coderabbit-round.mts";

// The fixture's git must not read the developer's config or run their hooks.
process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
process.env["GIT_CONFIG_NOSYSTEM"] = "1";
process.env["GIT_AUTHOR_NAME"] = process.env["GIT_COMMITTER_NAME"] = "Fixture";
process.env["GIT_AUTHOR_EMAIL"] = process.env["GIT_COMMITTER_EMAIL"] = "fixture@example.invalid";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const ORIGINAL = "def f(x):\n    return x\n\n\ndef g(x):\n    return x * 2\n";

/** origin.git with main and feat/x (one feature commit), and a work clone on feat/x. */
function fixture(): { work: string; state: string } {
  const root = mkdtempSync(join(tmpdir(), "cr-round-"));
  dirs.push(root);
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, work);
  git(work, "checkout", "-q", "-b", "main");
  writeFileSync(join(work, "README.md"), "# fixture\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "base");
  git(work, "push", "-q", "origin", "main");
  git(work, "checkout", "-q", "-b", "feat/x");
  writeFileSync(join(work, "app.py"), ORIGINAL);
  writeFileSync(join(work, "notes.md"), "Some prose.\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "feat: f and g");
  git(work, "push", "-q", "-u", "origin", "feat/x");
  return { work, state: join(root, "state") };
}

/** Commit FILES as CodeRabbit round N's fix-commit (trailer included), and push it. */
function roundCommit(work: string, n: number, files: Record<string, string>, push = true): string {
  for (const [rel, body] of Object.entries(files)) writeFileSync(join(work, rel), body);
  git(work, "add", "-A");
  git(work, "commit", "-qm", `fix: CodeRabbit round ${n}\n\nCodeRabbit-Round: ${n}`);
  if (push) git(work, "push", "-q");
  return git(work, "rev-parse", "HEAD");
}

const MAJOR = "_⚠️ Potential issue_ | _🟠 Major_\n\n**g doubles twice.**\n\nIt does not.";
const MINOR = "_🧹 Nitpick_ | _🟡 Minor_\n\n**Name f better.**\n\nf says nothing.";

function thread(id: string, over: Partial<Thread> = {}, body = MAJOR, dbid = 100): Thread {
  return {
    id, isResolved: false, isOutdated: false, path: "app.py", line: 6, startLine: null,
    startedBy: "coderabbit",
    comments: [{ role: over.startedBy ?? "coderabbit", signed: false, key: null, body, databaseId: dbid, url: "" }],
    ...over,
  };
}

function report(work: string, threads: Thread[], over: Partial<Report> = {}): Report {
  const head = git(work, "rev-parse", "HEAD");
  return {
    headRefOid: head, headRefName: "feat/x", baseRefName: "main", reviewDecision: "CHANGES_REQUESTED",
    headRepoUrls: [git(work, "remote", "get-url", "origin")],
    headReviewed: true, pausedAtHead: false, inProgress: false, threads,
    reviews: [{ role: "coderabbit", signed: false, key: null, body: "", id: 1,
      state: "CHANGES_REQUESTED", commitId: head, submittedAt: "2026-12-03T10:00:00Z" }],
    comments: [], limitNotices: [], dropped: { threads: 0, threadComments: 0, reviews: 0, comments: 0 },
    ...over,
  };
}

/** GitHub in memory: writes show up in later reads, as on GitHub; every call is logged. */
class FakeGh implements Gh {
  calls: string[] = [];
  failReplyTo = new Set<number>();
  state: Report;
  private work: string;
  constructor(state: Report, work: string) { this.state = state; this.work = work; }
  read(): Report {
    this.calls.push("read");
    return { ...structuredClone(this.state), headRefOid: git(this.work, "rev-parse", "origin/feat/x") };
  }
  reply(databaseId: number, body: string): void {
    this.calls.push(`reply ${databaseId}`);
    if (this.failReplyTo.has(databaseId)) throw new Error("HTTP 502");
    const t = this.state.threads.find((x) => x.comments.some((c) => c.databaseId === databaseId));
    assert.ok(t, `no thread holds comment ${databaseId}`);
    t.comments.push({ ...text("agent", body), databaseId: 9000 + this.calls.length, url: "" });
  }
  resolve(threadId: string): void {
    this.calls.push(`resolve ${threadId}`);
    const t = this.state.threads.find((x) => x.id === threadId);
    assert.ok(t);
    t.isResolved = true;
  }
  comment(body: string): void {
    this.calls.push("comment");
    this.state.comments.push({ ...text("agent", body), id: 7000 + this.calls.length,
      createdAt: "", updatedAt: "", url: "" });
  }
}

function refusal(fn: () => unknown): RoundError {
  try { fn(); } catch (err) { if (err instanceof RoundError) return err; throw err; }
  assert.fail("expected a RoundError");
}

// ------------------------------------------------------------------ plan

test("severity: CodeRabbit's labels; anything unlabelled counts as Major", () => {
  assert.equal(severityOf("_⚠️ Potential issue_ | _🔴 Critical_\n\n**x**"), "critical");
  assert.equal(severityOf(MAJOR), "major");
  assert.equal(severityOf(MINOR), "minor");
  assert.equal(severityOf("_🧹 Nitpick_ | _🔵 Trivial_\n\n**x**"), "trivial");
  assert.equal(severityOf("_💡 Verification agent_ | _⚪ Info_"), "info");
  assert.equal(severityOf("**Something is off.**\n\nNo label at all."), "major");
});

test("plan: round 1 on a branch with no round commit, and the plan is written", () => {
  const { work, state } = fixture();
  const p = makePlan(report(work, [thread("T1")]), work, state);
  assert.equal(p.round, 1);
  assert.equal(p.cap, false);
  assert.ok(existsSync(join(state, "round-1.json")));
  assert.deepEqual(JSON.parse(readFileSync(join(state, "round-1.json"), "utf8")), p);
});

test("plan: the round counts the branch's CodeRabbit-Round commits; round 4 is the cap", () => {
  // The CodeRabbit loop's cap is 4 (user, 2026-12-04: "I want round 3 fixed"),
  // one more than advice-refine-test-loop's own.
  const { work, state } = fixture();
  roundCommit(work, 1, { "notes.md": "Prose 1.\n" });
  assert.equal(makePlan(report(work, [thread("T1")]), work, state).round, 2);
  roundCommit(work, 2, { "notes.md": "Prose 2.\n" });
  const three = makePlan(report(work, [thread("T1")]), work, state);
  assert.deepEqual([three.round, three.cap], [3, false]);
  roundCommit(work, 3, { "notes.md": "Prose 3.\n" });
  const p = makePlan(report(work, [thread("T1")]), work, state);
  assert.deepEqual([p.round, p.cap], [4, true]);
});

test("apply: a round-3 finding is fixed in round 3's commit, the cap being round 4", () => {
  const { work, state } = fixture();
  roundCommit(work, 1, { "notes.md": "1\n" });
  roundCommit(work, 2, { "notes.md": "2\n" });
  const { p, gh } = planned(work, state, [thread("T1", { line: 2 })]);
  roundCommit(work, 3, { "app.py": ORIGINAL.replace("return x\n", "return int(x)\n") }, false);
  const out = applyRound(p, { threads: { T1: { verdict: "fixed", reply: "Fixed." } } }, work, gh, state);
  assert.deepEqual([out.pushed, out.resolved], [true, ["T1"]]);
});

test("plan: a thread on a line a round commit wrote is on round code; an original line is not", () => {
  const { work, state } = fixture();
  roundCommit(work, 1, { "app.py": ORIGINAL.replace("    return x * 2\n", "    if x is None:\n        raise ValueError\n    return x * 2\n") });
  const p = makePlan(report(work, [
    thread("ROUND", { line: 7, startLine: 6 }),     // the guard round 1 added
    thread("ORIG", { line: 2 }),                    // f's body, from the feature commit
    thread("OUT", { line: 7, isOutdated: true }),   // outdated: no line on this head
  ]), work, state);
  const on = Object.fromEntries(p.threads.map((t) => [t.id, t.onRoundCode]));
  assert.deepEqual(on, { ROUND: true, ORIG: false, OUT: false });
});

test("plan: only unresolved threads CodeRabbit or the user started", () => {
  const { work, state } = fixture();
  const p = makePlan(report(work, [
    thread("CR"), thread("DONE", { isResolved: true }),
    thread("USER", { startedBy: "user" }, "Please rename f.", 200),
    thread("AGENT", { startedBy: "agent" }, "A note.", 300),
  ]), work, state);
  assert.deepEqual(p.threads.map((t) => [t.id, t.startedBy, t.replyTo]), [["CR", "coderabbit", 100], ["USER", "user", 200]]);
});

test("plan: refuses when the checkout is not at the PR's head", () => {
  const { work, state } = fixture();
  const r = report(work, [thread("T1")]);
  roundCommit(work, 1, { "notes.md": "unpushed\n" }, false);
  const err = refusal(() => makePlan(r, work, state));
  assert.equal(err.exitCode, 6);
  assert.equal(err.reason, "head-mismatch");
});

test("plan: no plan while CodeRabbit has not reviewed the head, with why", () => {
  const { work, state } = fixture();
  const cases: Array<[Partial<Report>, string]> = [
    [{ headReviewed: false }, "not-reviewed"],
    [{ headReviewed: false, pausedAtHead: true }, "paused"],
    [{ headReviewed: true, inProgress: true }, "in-progress"],
    [{ headReviewed: false, limitNotices: [{ id: 1, createdAt: "2026-12-03T11:00:00Z", updatedAt: "2026-12-03T11:00:00Z" }] }, "rate-limited"],
  ];
  for (const [over, reason] of cases) {
    const err = refusal(() => makePlan(report(work, [thread("T1")], over), work, state));
    assert.equal(err.exitCode, 2, reason);
    assert.equal(err.reason, reason);
  }
  assert.equal(existsSync(join(state, "round-1.json")), false);
});

// ------------------------------------------------------------------ apply

function planned(work: string, state: string, threads: Thread[]): { p: RoundPlan; gh: FakeGh } {
  const r = report(work, threads);
  return { p: makePlan(r, work, state), gh: new FakeGh(r, work) };
}

const GUARDED = ORIGINAL.replace("    return x * 2\n", "    if x is None:\n        raise ValueError\n    return x * 2\n");

test("apply: a fix that adds lines to code an earlier round wrote is refused (exit 4), nothing sent", () => {
  const { work, state } = fixture();
  roundCommit(work, 1, { "app.py": GUARDED });
  const { p, gh } = planned(work, state, [thread("T1", { line: 7, startLine: 6 })]);
  assert.equal(p.threads[0]?.onRoundCode, true);
  roundCommit(work, 2, { "app.py": GUARDED.replace("        raise ValueError\n", "        raise ValueError\n    if x < 0:\n        raise ValueError\n") }, false);
  const err = refusal(() => applyRound(p, { threads: { T1: { verdict: "fixed", reply: "Added a check.", reframe: REFRAME } } }, work, gh));
  assert.equal(err.exitCode, 4);
  assert.equal(err.reason, "fix-adds-to-round-code");
  assert.deepEqual(gh.calls, []);
  assert.notEqual(git(work, "rev-parse", "HEAD"), git(work, "rev-parse", "origin/feat/x"));
});

test("apply: a fix that removes round code passes: push, reply, then resolve", () => {
  const { work, state } = fixture();
  roundCommit(work, 1, { "app.py": GUARDED });
  const { p, gh } = planned(work, state, [thread("T1", { line: 7, startLine: 6 })]);
  const fix = roundCommit(work, 2, { "app.py": ORIGINAL }, false);
  const out = applyRound(p, { threads: { T1: { verdict: "fixed", reply: "Removed the guard round 1 added.", reframe: REFRAME } } }, work, gh);
  assert.equal(git(work, "rev-parse", "origin/feat/x"), fix);
  assert.deepEqual(gh.calls.filter((c) => c !== "read"), ["reply 100", "resolve T1"]);
  const sent = gh.state.threads[0]?.comments.at(-1);
  assert.ok(sent?.signed);
  assert.match(sent?.body ?? "", new RegExp(`^Round 2: fixed in ${fix.slice(0, 7)}`));
  assert.deepEqual(out.resolved, ["T1"]);
});

test("apply: reads the PR before its own push, so the push never moves the head mid-read", () => {
  // Every apply this session died after its push with "head moved during the
  // read": GitHub's headRefOid flips to the pushed commit partway through a
  // read. Here any read once origin has moved fails the same way.
  const { work, state } = fixture();
  roundCommit(work, 1, { "app.py": GUARDED });
  const { p, gh } = planned(work, state, [thread("T1", { line: 7, startLine: 6 })]);
  const settled = gh.read.bind(gh);
  gh.read = () => {
    if (git(work, "rev-parse", "origin/feat/x") !== p.head) throw new Incomplete("head moved during the read");
    return settled();
  };
  const fix = roundCommit(work, 2, { "app.py": ORIGINAL }, false);
  const out = applyRound(p, { threads: { T1: { verdict: "fixed", reply: "Removed the guard round 1 added.", reframe: REFRAME } } }, work, gh);
  assert.equal(git(work, "rev-parse", "origin/feat/x"), fix);
  assert.deepEqual(gh.calls.filter((c) => c !== "read"), ["reply 100", "resolve T1"]);
  assert.deepEqual(out.resolved, ["T1"]);
});

test("apply: run again after it finished, it sends nothing twice", () => {
  const { work, state } = fixture();
  const { p, gh } = planned(work, state, [thread("T1", { line: 2 })]);
  roundCommit(work, 1, { "app.py": ORIGINAL.replace("return x\n", "return int(x)\n") }, false);
  const v: Verdicts = { threads: { T1: { verdict: "fixed", reply: "Done." } },
    body: [{ finding: "README nit", severity: "trivial", verdict: "declined", reply: "Out of scope." }] };
  applyRound(p, v, work, gh);
  const first = gh.calls.filter((c) => c !== "read");
  applyRound(p, v, work, gh);
  assert.deepEqual(gh.calls.filter((c) => c !== "read"), first);
  assert.equal(gh.state.threads[0]?.comments.length, 2);
  assert.equal(gh.state.comments.length, 1);
});

test("apply: an interrupted run (pushed, not replied) finishes on a rerun", () => {
  const { work, state } = fixture();
  const { p, gh } = planned(work, state, [thread("T1", { line: 2 }), thread("T2", { line: 5 }, MAJOR, 101)]);
  roundCommit(work, 1, { "app.py": ORIGINAL.replace("return x\n", "return int(x)\n") }, false);
  const v: Verdicts = { threads: { T1: { verdict: "fixed", reply: "Done." }, T2: { verdict: "refuted", reply: "g(2) == 4, ran it." } } };
  gh.failReplyTo.add(101);
  assert.throws(() => applyRound(p, v, work, gh));
  assert.equal(gh.state.threads[1]?.isResolved, false, "no resolve without its reply");
  gh.failReplyTo.clear();
  applyRound(p, v, work, gh);
  assert.deepEqual(gh.state.threads.map((t) => [t.isResolved, t.comments.length]), [[true, 2], [true, 2]]);
});

test("apply: the user's thread gets a reply and stays open", () => {
  const { work, state } = fixture();
  const { p, gh } = planned(work, state, [thread("U", { startedBy: "user", line: 2 }, "Please make f an int.", 200)]);
  roundCommit(work, 1, { "app.py": ORIGINAL.replace("return x\n", "return int(x)\n") }, false);
  const out = applyRound(p, { threads: { U: { verdict: "fixed", reply: "Done." } } }, work, gh);
  assert.deepEqual(gh.calls.filter((c) => c !== "read"), ["reply 200"]);
  assert.deepEqual(out.open, ["U"]);
});

test("apply: a decline needs a Minor, Trivial or Info finding, or prose", () => {
  const { work, state } = fixture();
  const { p, gh } = planned(work, state, [
    thread("MAJ"), thread("MIN", {}, MINOR, 101), thread("DOC", { path: "notes.md", line: 1 }, MAJOR, 102)]);
  const decl = { verdict: "declined" as const, reply: "Not worth it here." };
  const err = refusal(() => applyRound(p, { threads: { MAJ: decl, MIN: decl, DOC: decl } }, work, gh));
  assert.equal(err.exitCode, 4);
  assert.equal(err.reason, "decline-needs-minor");
  assert.deepEqual(gh.calls, []);
  const out = applyRound(p, { threads: { MAJ: { verdict: "unconfirmed", reply: "Tried g(3): 6." }, MIN: decl, DOC: decl } }, work, gh);
  assert.deepEqual(out.resolved.sort(), ["DOC", "MIN"]);
  assert.deepEqual(out.open, ["MAJ"]);
});

test("apply: in the cap round a fix is refused (exit 5): not converging", () => {
  const { work, state } = fixture();
  roundCommit(work, 1, { "notes.md": "1\n" });
  roundCommit(work, 2, { "notes.md": "2\n" });
  roundCommit(work, 3, { "notes.md": "3\n" });
  const { p, gh } = planned(work, state, [thread("T1", { line: 2 })]);
  roundCommit(work, 4, { "app.py": ORIGINAL.replace("return x\n", "return int(x)\n") }, false);
  const err = refusal(() => applyRound(p, { threads: { T1: { verdict: "fixed", reply: "x" } } }, work, gh));
  assert.equal(err.exitCode, 5);
  assert.equal(err.reason, "not-converging");
  assert.deepEqual(gh.calls, []);
});

test("apply: a fixed verdict needs the round's one fix-commit on top of the planned head", () => {
  const { work, state } = fixture();
  const { p, gh } = planned(work, state, [thread("T1", { line: 2 })]);
  const err = refusal(() => applyRound(p, { threads: { T1: { verdict: "fixed", reply: "x" } } }, work, gh));
  assert.equal(err.reason, "no-fix-commit");
  writeFileSync(join(work, "app.py"), "x = 1\n");
  git(work, "commit", "-qam", "fix without the trailer");
  assert.equal(refusal(() => applyRound(p, { threads: { T1: { verdict: "fixed", reply: "x" } } }, work, gh)).reason, "no-fix-commit");
});

test("apply: every planned thread needs a verdict and a reply", () => {
  const { work, state } = fixture();
  const { p, gh } = planned(work, state, [thread("T1"), thread("T2", {}, MAJOR, 101)]);
  const err = refusal(() => applyRound(p, { threads: { T1: { verdict: "refuted", reply: "ran g(2): 4" } } }, work, gh));
  assert.equal(err.exitCode, 4);
  assert.equal(err.reason, "missing-verdict");
  const blank = refusal(() => applyRound(p, { threads: { T1: { verdict: "refuted", reply: " " }, T2: { verdict: "refuted", reply: "x" } } }, work, gh));
  assert.equal(blank.reason, "missing-verdict");
});

// ------------------------------------------------- ARTL close-out, round 1

test("apply: a later verdict on a re-planned thread in the same round is replied, not swallowed", () => {
  // Step 7: no push, plan again, same round number. T1 was left open as
  // unconfirmed; new evidence refutes it. The refutation must reach the thread
  // before it is resolved.
  const { work, state } = fixture();
  const gh = new FakeGh(report(work, [thread("T1")]), work);
  const p1 = makePlan(gh.read(), work, state);
  applyRound(p1, { threads: { T1: { verdict: "unconfirmed", reply: "Could not build a reproducer." } } }, work, gh);
  const p2 = makePlan(gh.read(), work, state);
  assert.equal(p2.round, 1);
  applyRound(p2, { threads: { T1: { verdict: "refuted", reply: "g(3) returned 6." } } }, work, gh);
  const bodies = gh.state.threads[0]?.comments.map((c) => c.body) ?? [];
  assert.ok(bodies.some((b) => b.includes("g(3) returned 6.")), bodies.join(" | "));
  assert.equal(gh.state.threads[0]?.isResolved, true);
});

test("apply: a second review's body findings in the same round get their own comment", () => {
  const { work, state } = fixture();
  const gh = new FakeGh(report(work, []), work);
  const p1 = makePlan(gh.read(), work, state);
  applyRound(p1, { threads: {}, body: [{ finding: "README", severity: "trivial", verdict: "declined", reply: "Prose taste." }] }, work, gh);
  const p2 = makePlan(gh.read(), work, state);
  applyRound(p2, { threads: {}, body: [{ finding: "Docstring", severity: "trivial", verdict: "declined", reply: "Style." }] }, work, gh);
  assert.equal(gh.calls.filter((c) => c === "comment").length, 2);
});

test("apply: rerunning the same verdicts posts nothing twice", () => {
  const { work, state } = fixture();
  const gh = new FakeGh(report(work, [thread("T1")]), work);
  const p = makePlan(gh.read(), work, state);
  const v: Verdicts = { threads: { T1: { verdict: "unconfirmed", reply: "No reproducer." } },
    body: [{ finding: "README", severity: "trivial", verdict: "declined", reply: "Prose taste." }] };
  applyRound(p, v, work, gh);
  applyRound(p, v, work, gh);
  assert.equal(gh.calls.filter((c) => c.startsWith("reply")).length, 1);
  assert.equal(gh.calls.filter((c) => c === "comment").length, 1);
});

test("plan: a round that no longer exists on the branch leaves no plan behind", () => {
  // Plan round 2, then the round-1 commit is squashed away: plan writes
  // round 1 again, and apply must not pick the stale round-2 plan.
  const { work, state } = fixture();
  roundCommit(work, 1, { "app.py": ORIGINAL + "# r1\n" });
  makePlan(report(work, [thread("T1")]), work, state);
  assert.ok(existsSync(join(state, "round-2.json")));
  git(work, "reset", "-q", "--hard", "HEAD^");
  git(work, "push", "-q", "-f", "origin", "feat/x");
  const p = makePlan(report(work, [thread("T1")]), work, state);
  assert.equal(p.round, 1);
  assert.ok(!existsSync(join(state, "round-2.json")), "stale round-2 plan left behind");
});

test("apply: a Critical or Major review-body finding is never declined", () => {
  const { work, state } = fixture();
  const gh = new FakeGh(report(work, []), work);
  const p = makePlan(gh.read(), work, state);
  const err = refusal(() => applyRound(p, { threads: {}, body: [
    { finding: "Outside diff: g overflows", severity: "critical", verdict: "declined", reply: "Meh." }] }, work, gh));
  assert.equal(err.reason, "decline-needs-minor");
  const missing = refusal(() => applyRound(p, { threads: {}, body: [
    { finding: "README", verdict: "declined", reply: "Taste." }] } as Verdicts, work, gh));
  assert.equal(missing.reason, "missing-verdict");
  assert.equal(gh.calls.filter((c) => c === "comment").length, 0);
});

// ------------------------------------------------- ARTL close-out, round 2

test("apply: a reply quoting an unclosed HTML comment opener is not sent again on a rerun", () => {
  // The reader strips from that opener through the signature's closer, so the
  // posted body must be compared after the same strip, signature included.
  const { work, state } = fixture();
  const gh = new FakeGh(report(work, [thread("T1")]), work);
  const p = makePlan(gh.read(), work, state);
  const v: Verdicts = { threads: { T1: { verdict: "refuted", reply: "The `<!--` opener is escaped on line 3." } } };
  applyRound(p, v, work, gh);
  applyRound(p, v, work, gh);
  assert.equal(gh.calls.filter((c) => c.startsWith("reply")).length, 1);
});

// ------------------------------------------------- ARTL close-out, round 3

test("apply: an unclosed HTML comment opener in one body reply does not hide a changed later verdict", () => {
  const { work, state } = fixture();
  const gh = new FakeGh(report(work, []), work);
  const p1 = makePlan(gh.read(), work, state);
  const b1 = { finding: "Escaping", severity: "minor" as const, verdict: "declined" as const, reply: "The `<!--` opener is fine." };
  applyRound(p1, { threads: {}, body: [b1, { finding: "Overflow", severity: "major", verdict: "unconfirmed", reply: "No reproducer." }] }, work, gh);
  const p2 = makePlan(gh.read(), work, state);
  applyRound(p2, { threads: {}, body: [b1, { finding: "Overflow", severity: "major", verdict: "refuted", reply: "g(3) returned 6." }] }, work, gh);
  assert.equal(gh.calls.filter((c) => c === "comment").length, 2);
});

// ------------------------------------- fresh ARTL close-out and dogfooding

// CodeRabbit's thread header as it posted it on claude-config #128 (2026-12):
// a severity badge, then category and effort, then the title on its own line.
const badge = (sev: string): string =>
  `**<picture><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/` +
  `${sev === "Minor" ? "amber" : sev.toLowerCase()}-16.svg" width="16" height="16" align="absmiddle" alt="">` +
  `</picture> ${sev}** · **Functional Correctness** · **Heavy lift**\n\n**A head change can exit 0.**\n\nWith it...`;

test("plan: reads the severity and title of CodeRabbit's current thread header", () => {
  assert.equal(severityOf(badge("Minor")), "minor");
  assert.equal(severityOf(badge("Major")), "major");
  assert.equal(severityOf(badge("Critical")), "critical");
  const { work, state } = fixture();
  const p = makePlan(report(work, [thread("T1", {}, badge("Minor"))]), work, state);
  assert.deepEqual([p.threads[0]?.severity, p.threads[0]?.title], ["minor", "A head change can exit 0."]);
});

test("apply: verdicts that are not the documented shape are refused, not a crash", () => {
  for (const text of ['{"threads": []}', '{"threads": {"T1": null}}', '{"threads": {}, "body": [null]}',
    '{"threads": {}, "body": {}}', "[]"]) {
    assert.equal(refusal(() => parseVerdicts(text)).reason, "bad-verdicts", text);
  }
  assert.deepEqual(parseVerdicts('{"threads": {}}'), { threads: {} });
  // Shapes that passed before the parse keep passing (ARTL cf5c251-0255 r2):
  // no `threads` is no thread verdicts; a null `body` is no body list.
  assert.deepEqual(parseVerdicts('{"body": []}'), { threads: {}, body: [] });
  assert.deepEqual(parseVerdicts('{"threads": {}, "body": null}'), { threads: {} });
});

test("apply: a round whose plan lists CodeRabbit reviews needs a body list, empty or not", () => {
  // Review-body findings have no thread: leaving `body` out answered none of
  // them and apply exited 0. An explicit [] says the bodies hold no finding.
  const { work, state } = fixture();
  const base = report(work, []);
  const review = { ...base.reviews[0]!, body: "## Actionable comments\n\n**Outside diff range: g overflows**" };
  const gh = new FakeGh({ ...base, reviews: [review] }, work);
  const p = makePlan(gh.read(), work, state);
  assert.equal(p.reviews.length, 1);
  assert.equal(refusal(() => applyRound(p, { threads: {} }, work, gh)).reason, "missing-verdict");
  applyRound(p, { threads: {}, body: [] }, work, gh);
});

// ------------------------------------------------- fresh close-out 26010bd-0515

test("apply: in the cap round a reproduced finding is answered and left open; the rest are answered", () => {
  const { work, state } = fixture();
  roundCommit(work, 1, { "notes.md": "1\n" });
  roundCommit(work, 2, { "notes.md": "2\n" });
  roundCommit(work, 3, { "notes.md": "3\n" });
  const { p, gh } = planned(work, state, [thread("T1", { line: 2 }), thread("T2", { line: 5 }, MAJOR, 101)]);
  assert.equal(p.cap, true);
  const out = applyRound(p, { threads: { T1: { verdict: "reproduced", reply: "f(None) raised; not fixed here.", reframe: REFRAME },
    T2: { verdict: "refuted", reply: "g(2) == 4, ran it." } } }, work, gh);
  assert.deepEqual(out.reproduced, ["T1"]);
  assert.deepEqual(gh.state.threads.map((t) => [t.isResolved, t.comments.length]), [[false, 2], [true, 2]]);
});

test("apply: before the cap a reproduced finding is fixed, never left as reproduced", () => {
  const { work, state } = fixture();
  const { p, gh } = planned(work, state, [thread("T1", { line: 2 })]);
  const err = refusal(() => applyRound(p, { threads: { T1: { verdict: "reproduced", reply: "x" } } }, work, gh));
  assert.equal(err.exitCode, 4);
  assert.deepEqual(gh.calls, []);
});

test("plan: a checkout without origin/<base> is refused with a reason, not a crash", () => {
  const { work, state } = fixture();
  git(work, "update-ref", "-d", "refs/remotes/origin/main");
  const err = refusal(() => makePlan(report(work, [thread("T1", { line: 2 })]), work, state));
  assert.equal(err.exitCode, 6);
  assert.equal(err.reason, "no-base-ref");
});

test("plan: a round whose apply stopped partway is finished by apply, never planned over", () => {
  const { work, state } = fixture();
  const r = report(work, [thread("T1", { line: 2 }), thread("T2", { line: 5 }, MAJOR, 101)]);
  const gh = new FakeGh(r, work);
  const p = makePlan(r, work, state);
  roundCommit(work, 1, { "app.py": ORIGINAL.replace("return x\n", "return int(x)\n") }, false);
  const v: Verdicts = { threads: { T1: { verdict: "fixed", reply: "Done." }, T2: { verdict: "refuted", reply: "ran it." } } };
  gh.failReplyTo.add(101);
  assert.throws(() => applyRound(p, v, work, gh, state));
  const err = refusal(() => makePlan(gh.read(), work, state));
  assert.equal(err.exitCode, 4);
  assert.equal(err.reason, "unfinished-round");
  gh.failReplyTo.clear();
  applyRound(p, v, work, gh, state);
  assert.equal(makePlan(gh.read(), work, state).round, 2);
});

test("apply: only the agent's own comment carrying a reply's key counts as that reply sent", () => {
  const { work, state } = fixture();
  const { p, gh } = planned(work, state, [thread("T1", { line: 2 })]);
  const reply = "Round 1: not changed: refuted.\n\ng(2) == 4, ran it.";
  const quoted = { ...text("coderabbit", `> ${reply}\n\n<!-- claude-agent-reply key=${keyOf(reply)} -->`),
    databaseId: 555, url: "" };
  gh.state.threads[0]?.comments.push(quoted);
  applyRound(p, { threads: { T1: { verdict: "refuted", reply: "g(2) == 4, ran it." } } }, work, gh);
  assert.deepEqual(gh.calls.filter((c) => c.startsWith("reply")), ["reply 100"]);
});

test("apply: a push that fails (origin moved) leaves no round in flight to block the next plan", () => {
  const { work, state } = fixture();
  const r = report(work, [thread("T1", { line: 2 })]);
  const gh = new FakeGh(r, work);
  const p = makePlan(r, work, state);
  roundCommit(work, 1, { "app.py": ORIGINAL.replace("return x\n", "return int(x)\n") }, false);
  const other = join(work, "..", "other");
  git(join(work, ".."), "clone", "-q", "-b", "feat/x", join(work, "..", "origin.git"), other);
  writeFileSync(join(other, "notes.md"), "someone else\n");
  git(other, "commit", "-qam", "docs: someone else");
  git(other, "push", "-q");
  assert.throws(() => applyRound(p, { threads: { T1: { verdict: "fixed", reply: "Done." } } }, work, gh, state));
  assert.deepEqual(gh.calls.filter((c) => c !== "read"), []);
  let reason = "";
  try { makePlan(gh.read(), work, state); } catch (err) { if (err instanceof RoundError) reason = err.reason; else throw err; }
  assert.notEqual(reason, "unfinished-round");
});

// ------------------------------------------------- CodeRabbit on #132, round 1

test("plan: a review-body finding left unconfirmed stays listed in later plans until a verdict closes it", () => {
  // Body findings have no thread to stay open: after the round's push the
  // next plan lists only the new head's reviews, and the finding was gone.
  const { work, state } = fixture();
  const base = report(work, [thread("T1", { line: 2 })]);
  const review = { ...base.reviews[0]!, body: "**Outside diff range: g overflows**" };
  const gh = new FakeGh({ ...base, reviews: [review] }, work);
  const p = makePlan(gh.read(), work, state);
  roundCommit(work, 1, { "notes.md": "1\n" }, false);
  applyRound(p, { threads: { T1: { verdict: "fixed", reply: "Fixed." } },
    body: [{ finding: "g overflows", severity: "major", path: "app.py", verdict: "unconfirmed",
      reply: "g(10**6) returned; no overflow seen, none ruled out." }] }, work, gh, state);
  gh.state = report(work, []);
  const next = makePlan(gh.read(), work, state);
  assert.deepEqual(next.openBody.map((b) => [b.finding, b.round]), [["g overflows", 1]]);
  applyRound(next, { threads: {}, body: [{ finding: "g overflows", severity: "major", path: "app.py",
    verdict: "refuted", reply: "g caps at 30: ran g(10**6)." }] }, work, gh, state);
  gh.state = report(work, []);
  assert.deepEqual(makePlan(gh.read(), work, state).openBody, []);
});

test("apply: the skill's recovery after another push lands on an unfinished round plans the next round", () => {
  // CodeRabbit on #132: with the round's commit pushed and its replies cut
  // off, a push by someone else rejects every rerun's push, and plan refuses
  // the unfinished round. The skill's way out: drop the marker, fast-forward,
  // plan; the unanswered thread comes back in the next round.
  const { work, state } = fixture();
  const { p, gh } = planned(work, state, [thread("T1", { line: 2 }), thread("T2", { line: 5 }, MAJOR, 101)]);
  const fix = roundCommit(work, 1, { "notes.md": "1\n" }, false);
  const verdicts = { threads: { T1: { verdict: "fixed" as const, reply: "Fixed." },
    T2: { verdict: "fixed" as const, reply: "Fixed too." } } };
  gh.failReplyTo.add(101);
  assert.throws(() => applyRound(p, verdicts, work, gh, state), /HTTP 502/);
  writeFileSync(join(work, "other.txt"), "someone else\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "chore: someone else's push");
  git(work, "push", "-q", "origin", "HEAD:feat/x");
  git(work, "reset", "-q", "--hard", fix);
  gh.failReplyTo.clear();
  assert.throws(() => applyRound(p, verdicts, work, gh, state));
  assert.equal(refusal(() => makePlan(gh.read(), work, state)).reason, "unfinished-round");
  rmSync(join(state, "round-1.inflight"));
  git(work, "pull", "-q", "--ff-only");
  const next = makePlan({ ...gh.read(), threads: gh.state.threads }, work, state);
  assert.equal(next.round, 2);
  assert.deepEqual(next.threads.map((t) => t.id), ["T2"]);
});

// ------------------------------------------------- CodeRabbit on #132, round 2

const OPEN = (path: string): BodyVerdict => ({ finding: "g overflows", severity: "major", path,
  verdict: "unconfirmed", reply: "g(10**6) returned; no overflow seen, none ruled out." });

/** Round 1 leaves BODY open; the next plan, on a head with no review body. */
function bodyLeftOpen(work: string, state: string, body: BodyVerdict[]): { next: RoundPlan; gh: FakeGh } {
  const { p, gh } = planned(work, state, []);
  applyRound(p, { threads: {}, body }, work, gh, state);
  gh.state = report(work, []);
  return { next: makePlan(gh.read(), work, state), gh };
}

test("apply: a verdict on one body finding leaves open a same-titled finding on another path", () => {
  const { work, state } = fixture();
  const { next, gh } = bodyLeftOpen(work, state, [OPEN("app.py"), OPEN("notes.md")]);
  assert.equal(next.openBody.length, 2);
  applyRound(next, { threads: {}, body: [{ ...OPEN("app.py"), verdict: "refuted", reply: "Ran g(10**6)." }] },
    work, gh, state);
  gh.state = report(work, []);
  assert.deepEqual(makePlan(gh.read(), work, state).openBody.map((b) => b.path), ["notes.md"]);
});

test("plan: another repository's PR of the same number does not inherit its open body findings", () => {
  // A fork and its upstream, handled from one checkout: same PR number, own records.
  const { work, state } = fixture();
  bodyLeftOpen(work, stateDir(state, "fork/x", 1), [OPEN("app.py")]);
  assert.equal(makePlan(report(work, []), work, stateDir(state, "fork/x", 1)).openBody.length, 1);
  assert.deepEqual(makePlan(report(work, []), work, stateDir(state, "upstream/x", 1)).openBody, []);
});

test("apply: the open body findings are replaced whole, never rewritten in place", () => {
  // An interrupted in-place write leaves the record cut short; a new file
  // renamed over it is the old record or the new one. A read-only record
  // tells them apart: writing into it fails, replacing it does not.
  const { work, state } = fixture();
  bodyLeftOpen(work, state, [OPEN("app.py")]);
  chmodSync(join(state, "open-body.json"), 0o444);
  const { p, gh } = planned(work, state, []);
  applyRound(p, { threads: {}, body: [{ ...OPEN("app.py"), verdict: "refuted", reply: "Ran g(10**6)." }] },
    work, gh, state);
  assert.deepEqual(JSON.parse(readFileSync(join(state, "open-body.json"), "utf8")), []);
});

test("apply: a body finding left open is recorded before anything is sent", () => {
  // The skill's recovery drops an apply that stopped partway; the open body
  // finding must already be on record for the next plan to list it.
  const { work, state } = fixture();
  const { p, gh } = planned(work, state, [thread("T1", { line: 2 })]);
  gh.failReplyTo.add(100);
  assert.throws(() => applyRound(p, { threads: { T1: { verdict: "refuted", reply: "Ran f(1)." } },
    body: [OPEN("app.py")] }, work, gh, state), /HTTP 502/);
  rmSync(join(state, "round-1.inflight"));
  assert.deepEqual(makePlan(gh.read(), work, state).openBody.map((b) => b.finding), ["g overflows"]);
});

// ------------------------------------------------- CodeRabbit on #132, round 3

test("apply: a checkout whose origin is not the PR's head repository is refused, nothing pushed or sent", () => {
  // origin pointed at another writable repository with the same history: the
  // fix went there while the PR got "fixed" replies.
  const { work, state } = fixture();
  const { p, gh } = planned(work, state, [thread("T1", { line: 2 })]);
  const wrong = join(work, "..", "wrong.git");
  git(join(work, ".."), "clone", "-q", "--bare", join(work, "..", "origin.git"), wrong);
  git(work, "remote", "set-url", "origin", wrong);
  const before = git(wrong, "rev-parse", "feat/x");
  roundCommit(work, 1, { "app.py": ORIGINAL.replace("return x\n", "return int(x)\n") }, false);
  const err = refusal(() => applyRound(p, { threads: { T1: { verdict: "fixed", reply: "Fixed." } } }, work, gh, state));
  assert.deepEqual([err.exitCode, err.reason], [4, "other-origin"]);
  assert.equal(git(wrong, "rev-parse", "feat/x"), before);
  assert.deepEqual(gh.calls, []);
});

test("plan: the PR's head repository is the one GitHub reports, in any of git's URL forms", () => {
  const forms = ["https://github.com/Acme/Widget", "https://github.com/acme/widget.git",
    "git@github.com:acme/widget.git", "ssh://git@github.com/acme/widget", "https://x-access-token:t@github.com/acme/widget/"];
  for (const f of forms) assert.ok(sameRepo(f, ["https://github.com/acme/widget", "git@github.com:acme/widget.git"]), f);
  assert.ok(!sameRepo("https://github.com/fork/widget", ["https://github.com/acme/widget"]));
  assert.ok(!sameRepo("https://github.com/acme/widget2", ["https://github.com/acme/widget"]));
  assert.ok(!sameRepo("https://github.com/acme/widget", []));
});

// ------------------------------------------------- reframe gate
// A finding on an area an earlier round's fix already touched is the stacking
// loop: a fixed or declined verdict there carries the topwit reframe, and so
// does a reproduced one at the cap.

const REFRAME = { cause: "start races the device open", rootChange: "start owns the open; no client-side guard",
  advisor: "CONSULT dispatch: one owner for the open, the guards go" };
const reframeOf = (p: RoundPlan): Record<string, boolean> => Object.fromEntries(p.threads.map((t) => [t.id, t.reframe]));

test("plan: no thread needs a reframe in round 1", () => {
  const { work, state } = fixture();
  const p = makePlan(report(work, [thread("T1", { line: 2 }), thread("DOC", { path: "notes.md", line: 1 }, MAJOR, 101)]),
    work, state);
  assert.deepEqual(reframeOf(p), { T1: false, DOC: false });
  assert.deepEqual(p.reframePaths, []);
});

test("plan: a thread on round code needs a reframe", () => {
  const { work, state } = fixture();
  roundCommit(work, 1, { "app.py": GUARDED });
  const p = makePlan(report(work, [thread("ROUND", { line: 7, startLine: 6 }), thread("DOC", { path: "notes.md", line: 1 }, MAJOR, 101)]),
    work, state);
  assert.deepEqual(reframeOf(p), { ROUND: true, DOC: false });
});

test("plan: a file an earlier round's fix-commit touched needs no reframe off the lines it wrote", () => {
  // Gating every finding in a touched file would train boilerplate reframes; blame is the precise signal.
  const { work, state } = fixture();
  roundCommit(work, 1, { "app.py": ORIGINAL + "# r1\n" });
  const p = makePlan(report(work, [thread("ORIG", { line: 2 }), thread("DOC", { path: "notes.md", line: 1 }, MAJOR, 101)]),
    work, state);
  assert.deepEqual(p.threads.map((t) => [t.id, t.onRoundCode, t.reframe]), [["ORIG", false, false], ["DOC", false, false]]);
  assert.deepEqual(p.reframePaths, []);
});

test("plan: a file an earlier round declined or left unconfirmed a finding on needs a reframe", () => {
  const { work, state } = fixture();
  const { p: p1, gh } = planned(work, state, [thread("D", { path: "notes.md", line: 1 }, MINOR),
    thread("U", { line: 2 }, MAJOR, 101), thread("F", { path: "README.md", line: 1 }, MAJOR, 102)]);
  roundCommit(work, 1, { "README.md": "# fixture, r1\n" }, false);
  applyRound(p1, {
    threads: { D: { verdict: "declined", reply: "Taste." }, U: { verdict: "unconfirmed", reply: "No reproducer." },
      F: { verdict: "fixed", reply: "Fixed." } },
    body: [{ finding: "Docstring", severity: "trivial", path: "lib.py", verdict: "declined", reply: "Style." },
      { finding: "Race", severity: "major", path: "rec.py", verdict: "unconfirmed", reply: "No reproducer." },
      { finding: "Typo", severity: "trivial", path: "fixed.py", verdict: "fixed", reply: "Fixed." }] }, work, gh, state);
  const p = makePlan(report(work, [thread("D2", { path: "notes.md", line: 1 }, MINOR), thread("U2", { line: 5 }, MAJOR, 102),
    thread("R", { path: "README.md", line: 1 }, MAJOR, 103)]), work, state);
  assert.deepEqual(reframeOf(p), { D2: true, U2: true, R: true });
  assert.deepEqual(p.threads.map((t) => [t.id, t.onRoundCode]), [["D2", false], ["U2", false], ["R", true]]);
  assert.deepEqual(p.reframePaths, ["app.py", "lib.py", "notes.md", "rec.py"]);
});

/** Round 2 on a branch whose round 1 wrote app.py's guard; T1 sits on that guard, T2 on prose. */
function roundTwo(work: string, state: string): { p: RoundPlan; gh: FakeGh } {
  roundCommit(work, 1, { "app.py": GUARDED });
  const r = planned(work, state, [thread("T1", { line: 7, startLine: 6 }), thread("T2", { path: "notes.md", line: 1 }, MINOR, 101)]);
  assert.deepEqual(reframeOf(r.p), { T1: true, T2: false });
  return r;
}

test("apply: a fixed or declined verdict on a finding that needs a reframe is refused without one (exit 4)", () => {
  for (const verdict of ["fixed", "declined"] as const) {
    const { work, state } = fixture();
    const { p, gh } = roundTwo(work, state);
    const minor = { ...p, threads: p.threads.map((t) => ({ ...t, severity: "minor" as const })) };
    const pushed = git(work, "rev-parse", "origin/feat/x");
    if (verdict === "fixed") roundCommit(work, 2, { "app.py": ORIGINAL }, false);
    const err = refusal(() => applyRound(minor, { threads: { T1: { verdict, reply: "Done." },
      T2: { verdict: "refuted", reply: "Ran it." } } }, work, gh));
    assert.deepEqual([err.exitCode, err.reason], [4, "needs-reframe"], verdict);
    assert.match(err.message, /T1/);
    assert.deepEqual(gh.calls, [], verdict);
    assert.equal(git(work, "rev-parse", "origin/feat/x"), pushed, verdict);
  }
});

test("apply: the needs-reframe refusal names topwit and the advisor's CONSULT dispatch", () => {
  const { work, state } = fixture();
  const { p, gh } = roundTwo(work, state);
  roundCommit(work, 2, { "app.py": ORIGINAL }, false);
  const err = refusal(() => applyRound(p, { threads: { T1: { verdict: "fixed", reply: "Done." },
    T2: { verdict: "refuted", reply: "Ran it." } } }, work, gh));
  assert.match(err.message, /`topwit`/);
  assert.match(err.message, /`advisor`/);
  assert.match(err.message, /CONSULT dispatch/);
});

test("apply: a fixed verdict that carries a complete reframe passes", () => {
  const { work, state } = fixture();
  const { p, gh } = roundTwo(work, state);
  const fix = roundCommit(work, 2, { "app.py": ORIGINAL }, false);
  const out = applyRound(p, { threads: { T1: { verdict: "fixed", reply: "Removed the guard.", reframe: REFRAME },
    T2: { verdict: "refuted", reply: "Ran it." } } }, work, gh);
  assert.equal(git(work, "rev-parse", "origin/feat/x"), fix);
  assert.deepEqual(out.resolved, ["T1", "T2"]);
});

test("apply: an incomplete reframe is refused", () => {
  const { work, state } = fixture();
  const { p, gh } = roundTwo(work, state);
  roundCommit(work, 2, { "app.py": ORIGINAL }, false);
  const bad: unknown[] = [{ ...REFRAME, advisor: " " }, { cause: REFRAME.cause, rootChange: REFRAME.rootChange },
    { ...REFRAME, rootChange: 3 }, "topwit says so"];
  for (const reframe of bad) {
    const err = refusal(() => applyRound(p, { threads: { T1: { verdict: "fixed", reply: "Done.", reframe },
      T2: { verdict: "refuted", reply: "Ran it." } } } as unknown as Verdicts, work, gh));
    assert.equal(err.reason, "needs-reframe", JSON.stringify(reframe));
  }
  assert.deepEqual(gh.calls, []);
});

test("apply: refuted and unconfirmed verdicts need no reframe", () => {
  for (const verdict of ["refuted", "unconfirmed"] as const) {
    const { work, state } = fixture();
    const { p, gh } = roundTwo(work, state);
    const out = applyRound(p, { threads: { T1: { verdict, reply: "Ran backoff(None): raised." },
      T2: { verdict: "refuted", reply: "Ran it." } } }, work, gh);
    assert.ok(out.replied.includes("T1"), verdict);
  }
});

test("apply: a body finding on a file an earlier round declined a finding on needs a reframe to be fixed or declined", () => {
  const { work, state } = fixture();
  const first = planned(work, state, []);
  applyRound(first.p, { threads: {}, body: [
    { finding: "Naming", severity: "trivial", path: "app.py", verdict: "declined", reply: "Taste." }] }, work, first.gh, state);
  roundCommit(work, 1, { "notes.md": "1\n" });
  const { p, gh } = planned(work, state, []);
  const nit = { finding: "Docstring", severity: "trivial" as const, verdict: "declined" as const, reply: "Style." };
  const err = refusal(() => applyRound(p, { threads: {}, body: [{ ...nit, path: "app.py" }] }, work, gh));
  assert.deepEqual([err.exitCode, err.reason], [4, "needs-reframe"]);
  assert.match(err.message, /body: Docstring/);
  applyRound(p, { threads: {}, body: [{ ...nit, path: "notes.md" }, { ...nit, finding: "Naming" }] }, work, gh);
  applyRound(p, { threads: {}, body: [{ ...nit, path: "app.py", reframe: REFRAME }] }, work, gh);
});

test("apply: at the cap a reproduced finding carries a reframe, on any file", () => {
  const { work, state } = fixture();
  roundCommit(work, 1, { "notes.md": "1\n" });
  roundCommit(work, 2, { "notes.md": "2\n" });
  roundCommit(work, 3, { "notes.md": "3\n" });
  const { p, gh } = planned(work, state, [thread("T1", { line: 2 })]);
  assert.deepEqual([p.cap, p.threads[0]?.reframe], [true, false]);
  const err = refusal(() => applyRound(p, { threads: { T1: { verdict: "reproduced", reply: "f(None) raised." } } },
    work, gh));
  assert.deepEqual([err.exitCode, err.reason], [4, "needs-reframe"]);
  assert.match(err.message, /redesign/);
  const out = applyRound(p, { threads: { T1: { verdict: "reproduced", reply: "f(None) raised.", reframe: REFRAME } } },
    work, gh);
  assert.deepEqual(out.reproduced, ["T1"]);
});

test("apply: the cap's not-converging refusal names topwit and the advisor's CONSULT dispatch", () => {
  const { work, state } = fixture();
  roundCommit(work, 1, { "notes.md": "1\n" });
  roundCommit(work, 2, { "notes.md": "2\n" });
  roundCommit(work, 3, { "notes.md": "3\n" });
  const { p, gh } = planned(work, state, [thread("T1", { line: 2 })]);
  roundCommit(work, 4, { "app.py": ORIGINAL.replace("return x\n", "return int(x)\n") }, false);
  const err = refusal(() => applyRound(p, { threads: { T1: { verdict: "fixed", reply: "x", reframe: REFRAME } } }, work, gh));
  assert.deepEqual([err.exitCode, err.reason], [5, "not-converging"]);
  assert.match(err.message, /`topwit`/);
  assert.match(err.message, /`advisor`/);
  assert.match(err.message, /CONSULT dispatch/);
});

// ARTL round 1 on c250c48: a pass that lands no commit keeps its round number, and
// the replan that follows it (step 7) drops that pass's verdicts copy.

test("plan: a decline from a pass that landed no commit still marks its file after a replan", () => {
  const { work, state } = fixture();
  const { p, gh } = planned(work, state, [thread("D", { line: 2 }, MINOR)]);
  applyRound(p, { threads: { D: { verdict: "declined", reply: "Taste." } } }, work, gh, state);
  assert.equal(makePlan(gh.read(), work, state).round, 1);
  roundCommit(work, 1, { "notes.md": "1\n" });
  const next = makePlan(report(work, [thread("D2", { line: 5 }, MINOR, 101)]), work, state);
  assert.deepEqual([next.round, next.reframePaths, next.threads[0]?.reframe], [2, ["app.py"], true]);
  const err = refusal(() => applyRound(next, { threads: { D2: { verdict: "declined", reply: "Taste." } } }, work,
    new FakeGh(report(work, [thread("D2", { line: 5 }, MINOR, 101)]), work), state));
  assert.equal(err.reason, "needs-reframe");
});

test("plan: a round-2 decline marks its file for the same round's replan", () => {
  const { work, state } = fixture();
  roundCommit(work, 1, { "app.py": GUARDED });
  const { p, gh } = planned(work, state, [thread("D", { path: "notes.md", line: 1 }, MINOR)]);
  assert.equal(p.round, 2);
  applyRound(p, { threads: { D: { verdict: "declined", reply: "Taste." } } }, work, gh, state);
  const again = makePlan(report(work, [thread("N", { path: "notes.md", line: 1 }, MINOR, 101)]), work, state);
  assert.deepEqual([again.round, again.threads[0]?.reframe], [2, true]);
});

// ARTL round 2 on e1b8a2b: a first fix is not a second fix.

test("plan: in round 1, a finding an earlier pass left unconfirmed is fixed without a reframe", () => {
  const { work, state } = fixture();
  const { p, gh } = planned(work, state, [thread("U", { line: 2 })]);
  applyRound(p, { threads: { U: { verdict: "unconfirmed", reply: "No reproducer yet." } },
    body: [{ finding: "Overflow", severity: "major", path: "app.py", verdict: "unconfirmed", reply: "No reproducer." }] },
    work, gh, state);
  const again = makePlan(gh.read(), work, state);
  assert.deepEqual([again.round, again.threads[0]?.reframe, again.reframePaths], [1, false, []]);
  roundCommit(work, 1, { "app.py": ORIGINAL.replace("return x\n", "return int(x)\n") }, false);
  applyRound(again, { threads: { U: { verdict: "fixed", reply: "Reproduced with f('1'); fixed." } },
    body: [{ finding: "Overflow", severity: "major", path: "app.py", verdict: "fixed", reply: "Fixed." }] },
    work, gh, state);
  const two = makePlan(report(work, []), work, state);
  assert.deepEqual([two.round, two.reframePaths], [2, ["app.py"]]);
});

// CodeRabbit on #150, round 1: a plan saved before `reframe` existed (an apply
// resumed across the upgrade) has onRoundCode but no reframe flag.

const legacy = (p: RoundPlan): RoundPlan =>
  ({ ...p, threads: p.threads.map(({ reframe: _r, ...t }) => t) }) as unknown as RoundPlan;

test("apply: a saved plan without reframe flags still gates a fix on round code", () => {
  const { work, state } = fixture();
  const { p, gh } = roundTwo(work, state);
  roundCommit(work, 2, { "app.py": ORIGINAL }, false);
  const v = (reframe?: typeof REFRAME): Verdicts => ({ threads: {
    T1: { verdict: "fixed", reply: "Removed the guard.", ...(reframe === undefined ? {} : { reframe }) },
    T2: { verdict: "refuted", reply: "Ran it." } } });
  assert.equal(refusal(() => applyRound(legacy(p), v(), work, gh)).reason, "needs-reframe");
  assert.deepEqual(applyRound(legacy(p), v(REFRAME), work, gh).resolved, ["T1", "T2"]);
});

test("apply: a saved round-1 plan without reframe flags needs no reframe", () => {
  const { work, state } = fixture();
  const { p, gh } = planned(work, state, [thread("T1", { line: 2 })]);
  roundCommit(work, 1, { "app.py": ORIGINAL.replace("return x\n", "return int(x)\n") }, false);
  assert.deepEqual(applyRound(legacy(p), { threads: { T1: { verdict: "fixed", reply: "Fixed." } } }, work, gh).resolved,
    ["T1"]);
});
