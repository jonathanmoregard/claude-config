// One CodeRabbit round on a pull request, for addressing-coderabbit-review.
//
// usage, from the PR branch's checkout:
//   node coderabbit-round.mts plan  <owner>/<repo> <number>
//   node coderabbit-round.mts apply <owner>/<repo> <number> [<verdicts.json>]
// (node = /etc/profiles/per-user/jonathan/bin/node)
//
// The round record lives in the checkout's git directory,
// <git-common-dir>/coderabbit/<owner>%2F<repo>/pr-<number>/ (<dir>): it survives an
// interrupted session, is shared by the repo's worktrees, and is never
// committed.
//
// plan   Reads the PR through coderabbit-pr-read.mts (three allowlisted
//        authors, HTML comments stripped) and writes <dir>/round-<N>.json:
//        the round number N (the branch's `CodeRabbit-Round:` commits + 1),
//        `cap` (N >= 4), and each unresolved thread CodeRabbit or the user
//        started, with its parsed severity (unlabelled = major) and
//        `onRoundCode`: git blame puts its lines in a commit an earlier round
//        made; `answered`: the user already answered it and left it open. `openBody` lists the review-body findings an earlier round left
//        open (unconfirmed or reproduced; <dir>/open-body.json):
//        they have no thread, so they stay listed until a later body verdict
//        on the same finding closes them. Prints the plan. Refuses when the
//        checkout's HEAD is not the PR's head, or CodeRabbit has not finished
//        reviewing that head.
// apply  Reads <dir>/round-<N>.json (the highest N) and the agent's verdicts
//        file, given as the last argument (anywhere: the agent's file tools
//        may not write under .git), which it copies to
//        <dir>/round-<N>.verdicts.json; without the argument, that copy (a new
//        plan drops it: a new plan needs new verdicts):
//          {"threads": {"<thread id>": {"verdict": V, "reply": "<text>"}},
//           "body": [{"finding": "<title>", "severity": S, "path": "<file>",
//                     "verdict": V, "reply": "<text>"}],
//           "answered": "<the user's answer>"}
//        V is fixed | refuted | declined | unconfirmed | reproduced (not fixed
//        in the loop); S is CodeRabbit's
//        label on the body finding (critical | major | minor | trivial |
//        info); `path` is optional; `answered` only once the user has
//        answered the round's question. It checks the round's
//        rules, pushes the round's one fix-commit, replies to every thread
//        (signed), resolves the CodeRabbit threads it closed, and posts the
//        review-body verdicts as one signed PR comment. Idempotent: run it
//        again after an interruption; a reply or comment this round already
//        posted is not posted twice (a comment signed with its text's key is
//        already there),
//        a resolve comes only after its reply, and the verdicts argument is not
//        needed again.
//
// Rules apply enforces (each refusal sends nothing):
//   - every planned thread has a verdict and a non-blank reply;
//   - `declined` only for a Minor, Trivial or Info finding, or prose (.md),
//     review-body findings included;
//     an unproven Critical or Major code finding is `unconfirmed`: replied
//     to, left open for the user;
//   - a `fixed` verdict needs exactly one new commit on the planned head,
//     carrying `CodeRabbit-Round: <N>`; no fixed verdict, no new commit;
//   - no `fixed` verdict in the cap round, unless `answered` (the user chose
//     one more round): the fixes are not converging;
//   - no `reproduced` verdict without `answered`: the loop stops before apply
//     (user, 2026-12-07), so the round's fix, replies and resolves go out
//     together after the user's answer. Nothing is kept for the wait: the PR
//     and the branch record it. plan plans the round again with its unsent
//     fix-commits (HEAD ahead of the PR head only by `CodeRabbit-Round: <N>`
//     commits, `unsentFix`), and a finding the user already answered is
//     `answered` in the plan: a thread carrying apply's signed "left open for
//     the user" reply, or an open body finding recorded `reproduced`. It needs
//     no verdict, does not stop the round again, and gets no second reply;
//   - a push goes only to origin as configured when it is the repository
//     GitHub reports holding the PR's head branch (`other-origin` otherwise).
//   - a thread the user started is never resolved here: that is the user's.
//
// stdout: one JSON object (the plan; apply's summary; or a refusal
// {"refused": <reason>, "detail": ...}). Exit 0 done; 2 CodeRabbit has not
// reviewed the head (reason: not-reviewed | in-progress | paused |
// rate-limited); 3 incomplete GitHub read; 4 refused by a rule; 5 refused until
// the user answers (ask-user, not-converging), nothing sent; 6 HEAD is not the
// PR's head (nor this round's unsent fix-commits on it); 64 usage.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync }
  from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Incomplete, keyOf, read, signed, type Report, type Role } from "./coderabbit-pr-read.mts";

export type Severity = "critical" | "major" | "minor" | "trivial" | "info";
// `reproduced`: a finding that reproduced and is not fixed in the loop (the
// cap, or the skill's stop-patching rules); answered and left open for the user.
export type Verdict = "fixed" | "refuted" | "declined" | "unconfirmed" | "reproduced";
const VERDICTS: readonly Verdict[] = ["fixed", "refuted", "declined", "unconfirmed", "reproduced"];
const SEVERITIES: readonly Severity[] = ["critical", "major", "minor", "trivial", "info"];
const CAP = 4; // the CodeRabbit loop's cap (user, 2026-12-04; ARTL's is 3): a round-4 finding is not fixed
const TRAILER = "CodeRabbit-Round";

export interface PlanThread {
  id: string; replyTo: number; path: string | null; line: number | null; severity: Severity;
  title: string; startedBy: Role; isOutdated: boolean; onRoundCode: boolean;
  /** The user answered it and left it open: it carries apply's signed LEFT_OPEN reply. */
  answered: boolean;
}
export interface RoundPlan {
  repo: string; pr: number; round: number; cap: boolean; head: string; branch: string; base: string;
  headRepoUrls: string[]; threads: PlanThread[]; reviews: Array<{ id: number; state: string; body: string }>;
  openBody: OpenBody[];
  /** The round's fix-commit, made while the round waited on the user and not yet sent. */
  unsentFix?: string;
}
/** A review-body finding an earlier round left open for the user (unconfirmed or
 *  reproduced). It has no thread to stay open on, so the round record
 *  keeps it until a later body verdict on the same finding closes it. */
export interface OpenBody { finding: string; severity: Severity; path?: string; round: number; verdict?: Verdict }
const OPEN_BODY = "open-body.json";
const stillOpen = (v: Verdict): boolean => v === "unconfirmed" || v === "reproduced";
const sameBody = (a: { finding: string; path?: string }, b: { finding: string; path?: string }): boolean =>
  a.path === b.path && a.finding.trim() === b.finding.trim();
// apply's label on a `reproduced` reply. apply sends one only with the user's
// answer, so an agent reply carrying it marks the thread answered. Before
// 2026-12-07 the label was "left open for the user" and went out before anyone
// was asked: that one does not count.
const LEFT_OPEN = "reproduced, not fixed in the loop; left open by the user's answer";
const leftOpen = (body: string): boolean => body.trim().replace(/^Round \d+: /, "").startsWith(LEFT_OPEN);
function readOpenBody(state: string): OpenBody[] {
  const f = join(state, OPEN_BODY);
  if (!existsSync(f)) return [];
  const got: unknown = JSON.parse(readFileSync(f, "utf8"));
  if (!Array.isArray(got)) throw new RoundError(4, "bad-state", `${f} is not a list`);
  return got as OpenBody[];
}
export interface Verdicts {
  threads: Record<string, { verdict: Verdict; reply: string }>;
  body?: BodyVerdict[];
  /** The user's answer to the round's question, as they gave it: a round with a
   *  `reproduced` verdict sends nothing without it, and with it a cap-round fix
   *  the user chose is sent. */
  answered?: string;
}
export interface BodyVerdict {
  finding: string; severity: Severity; path?: string; verdict: Verdict; reply: string;
}
export interface Gh {
  read(): Report;
  reply(databaseId: number, body: string): void;
  resolve(threadId: string): void;
  comment(body: string): void;
}
export interface ApplyResult {
  round: number; head: string; pushed: boolean; replied: string[]; resolved: string[];
  open: string[]; declined: string[]; reproduced: string[];
}
export class RoundError extends Error {
  exitCode: number;
  reason: string;
  constructor(exitCode: number, reason: string, detail: string) {
    super(detail);
    this.exitCode = exitCode;
    this.reason = reason;
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

// CodeRabbit's severity label, as it writes it: "_🟠 Major_" (older), or a
// badge closing its header line, "**<picture>...</picture> Major** · ..."
// (claude-config #128, 2026-12).
const LABEL = /_(?:🔴|🟠|🟡|🔵|⚪)\s*(Critical|Major|Minor|Trivial|Info)_/u;
const BADGE = /<\/picture>\s*(Critical|Major|Minor|Trivial|Info)\*\*/;

export function severityOf(body: string): Severity {
  const head = body.slice(0, 800);
  const m = LABEL.exec(head) ?? BADGE.exec(head);
  return m?.[1] !== undefined ? m[1].toLowerCase() as Severity : "major";
}

// The title is the first line that is bold and nothing else: the badge line
// holds several bold runs, so it never matches.
function titleOf(body: string): string {
  const bold = /^\*\*([^*\n]+?)\*\*\s*$/m.exec(body)?.[1];
  return (bold ?? body.split("\n").find((l) => l.trim() !== "") ?? "").trim().slice(0, 160);
}

function isAncestor(cwd: string, from: string, to: string): boolean {
  try {
    git(cwd, "merge-base", "--is-ancestor", from, to);
    return true;
  } catch {
    return false;
  }
}

/** True when `to` is `from` plus commits that all carry round N's trailer. */
function onlyRoundCommits(cwd: string, from: string, to: string, round: number): boolean {
  if (!isAncestor(cwd, from, to)) return false;
  // One line per commit, its trailer after the hash: git() trims the output,
  // so a commit without the trailer must still leave a line.
  const lines = git(cwd, "log", `--format=%H %(trailers:key=${TRAILER},valueonly,separator=%x2C)`, `${from}..${to}`)
    .split("\n").map((l) => l.trim().split(" ")[1] ?? "");
  return lines.length > 0 && lines.every((t) => t === String(round));
}

/** The commits on this branch (since origin/<base>) that a CodeRabbit round made, each with its round. */
function roundCommits(cwd: string, base: string, head: string): Map<string, string> {
  try {
    git(cwd, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}`);
  } catch {
    throw new RoundError(6, "no-base-ref",
      `the checkout has no origin/${base} to count round commits from: git fetch origin ${base}, then plan again`);
  }
  const out = git(cwd, "log", `--format=%H %(trailers:key=${TRAILER},valueonly,separator=%x2C)`,
    `origin/${base}..${head}`);
  return new Map(out.split("\n").map((l) => l.trim().split(" ")).filter((p) => p.length > 1 && p[1] !== "")
    .map((p) => [p[0] ?? "", p[1] ?? ""]));
}

// A round can send more than one fix-commit (the user's answer adds one): count rounds, not commits.
const roundsDone = (ours: Map<string, string>): number => new Set(ours.values()).size;

function blamedCommits(cwd: string, rev: string, path: string, start: number, end: number): Set<string> {
  let out: string;
  try {
    out = git(cwd, "blame", "--porcelain", "-L", `${start},${end}`, rev, "--", path);
  } catch {
    return new Set(); // the lines are gone on this head: not round code
  }
  return new Set(out.split("\n").filter((l) => /^[0-9a-f]{40} \d+ \d+/.test(l)).map((l) => l.slice(0, 40)));
}

function notReviewed(r: Report): string | null {
  if (r.headReviewed && !r.inProgress) return null;
  if (r.inProgress) return "in-progress";
  if (r.pausedAtHead) return "paused";
  const lastReview = r.reviews.filter((x) => x.role === "coderabbit").map((x) => x.submittedAt).sort().at(-1) ?? "";
  if (r.limitNotices.some((n) => n.updatedAt > lastReview)) return "rate-limited";
  return "not-reviewed";
}

// apply writes this once its push went through, before it sends anything, and
// removes it when it finishes: while it exists, a round is half sent, and only
// apply finishes it.
const inflight = (state: string, round: number): string => join(state, `round-${round}.inflight`);
/** The round record of REPO's PR #PR, under the checkout's git directory GIT. */
export const stateDir = (git: string, repo: string, pr: number): string =>
  join(git, "coderabbit", encodeURIComponent(repo), `pr-${pr}`);

/** URL as one repository identity: host and path, no scheme, user, port, ".git" or
 *  trailing slash, any case (GitHub's own); a local path as its real path. */
function repoKey(url: string): string {
  const u = url.trim().replace(/^file:\/\//, "");
  if (u.startsWith("/")) return existsSync(u) ? realpathSync(u) : u;
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]*@)?([^/:]+)(?::\d+)?[:/]+(.*?)(?:\.git)?\/*$/i.exec(u);
  return m === null ? u : `${m[1]}/${m[2]}`.toLowerCase();
}
/** Whether URL names the repository GitHub reports as URLS (its https and ssh URLs). */
export const sameRepo = (url: string, urls: readonly string[]): boolean =>
  urls.some((x) => repoKey(x) === repoKey(url));

export function makePlan(r: Report, cwd: string, state: string, repo = "", pr = 0): RoundPlan {
  const stuck = existsSync(state) ? readdirSync(state).find((f) => /^round-\d+\.inflight$/.test(f)) : undefined;
  if (stuck !== undefined) {
    throw new RoundError(4, "unfinished-round", `${stuck.replace(".inflight", "")}'s apply stopped partway: run ` +
      "apply again, without a verdicts path, to finish it before planning the next round");
  }
  const why = notReviewed(r);
  if (why !== null) throw new RoundError(2, why, `CodeRabbit has not finished reviewing ${r.headRefOid.slice(0, 7)}`);
  const local = git(cwd, "rev-parse", "HEAD");
  const head = r.headRefOid;
  // A round that waited on the user may hold its fix-commits, made and not
  // sent: commits on the PR head, each carrying this round's trailer.
  const unsent = local !== head;
  if (unsent && !(isAncestor(cwd, head, local)
    && onlyRoundCommits(cwd, head, local, roundsDone(roundCommits(cwd, r.baseRefName, head)) + 1))) {
    throw new RoundError(6, "head-mismatch",
      `checkout HEAD ${local.slice(0, 7)} is not the PR head ${head.slice(0, 7)}, nor this round's unsent ` +
      "fix-commits on it: pull (a round's own fix-commits: git pull --rebase, never push them yourself) or push " +
      "first");
  }
  const ours = roundCommits(cwd, r.baseRefName, head);
  const round = roundsDone(ours) + 1;
  const threads: PlanThread[] = [];
  for (const t of r.threads) {
    if (t.isResolved || (t.startedBy !== "coderabbit" && t.startedBy !== "user")) continue;
    const first = t.comments[0];
    if (first === undefined) continue;
    let onRoundCode = false;
    if (!t.isOutdated && t.path !== null && t.line !== null) {
      const hit = blamedCommits(cwd, head, t.path, t.startLine ?? t.line, t.line);
      onRoundCode = [...hit].some((sha) => ours.has(sha));
    }
    threads.push({
      id: t.id, replyTo: first.databaseId, path: t.path, line: t.line, severity: severityOf(first.body),
      title: titleOf(first.body), startedBy: t.startedBy, isOutdated: t.isOutdated, onRoundCode,
      answered: t.comments.some((c) => c.role === "agent" && leftOpen(c.body)),
    });
  }
  const reviews = r.reviews.filter((x) => x.role === "coderabbit" && x.commitId === head && x.body !== "")
    .map((x) => ({ id: x.id, state: x.state, body: x.body }));
  const plan: RoundPlan = {
    repo, pr, round, cap: round >= CAP, head, branch: r.headRefName, base: r.baseRefName,
    headRepoUrls: r.headRepoUrls, threads, reviews,
    openBody: readOpenBody(state),
    ...(unsent ? { unsentFix: local } : {}),
  };
  mkdirSync(state, { recursive: true });
  // A later round's files belong to commits the branch no longer has (squashed
  // or dropped), and a verdicts copy judged the plan this one replaces: apply
  // must take neither for this plan's.
  for (const f of readdirSync(state)) {
    const m = /^round-(\d+)(\.verdicts)?\.json$/.exec(f);
    if (m?.[1] !== undefined && (Number(m[1]) > round || (m[2] !== undefined && Number(m[1]) === round))) {
      rmSync(join(state, f));
    }
  }
  writeFileSync(join(state, `round-${round}.json`), JSON.stringify(plan, null, 1) + "\n");
  return plan;
}

const declinable = (t: { severity: Severity; path?: string | null }): boolean =>
  t.severity === "minor" || t.severity === "trivial" || t.severity === "info" || (t.path ?? "").endsWith(".md");

function refuse(reason: string, detail: string, code = 4): never {
  throw new RoundError(code, reason, detail);
}

/** The verdicts file, parsed once into its documented shape; anything else is refused. */
export function parseVerdicts(text: string): Verdicts {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new RoundError(4, "bad-verdicts", `not JSON: ${String(err).slice(0, 200)}`);
  }
  const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
  const bad = (why: string): never => {
    throw new RoundError(4, "bad-verdicts", `${why}; the shape is {"threads": {<id>: {...}}, "body": [{...}]}`);
  };
  if (!isObj(raw)) bad("not an object");
  const o = raw as Record<string, unknown>;
  // Absent `threads` is no thread verdicts, and a null `body` no body list:
  // both passed before this parse, and the rules below judge them.
  const threads = o["threads"] ?? {};
  if (!isObj(threads)) bad("`threads` is not an object");
  if (Object.values(threads as Record<string, unknown>).some((x) => !isObj(x))) bad("a thread verdict is not an object");
  const body = o["body"] ?? undefined;
  if (body !== undefined && (!Array.isArray(body) || body.some((x) => !isObj(x)))) {
    bad("`body` is not a list of objects");
  }
  const answered = o["answered"];
  if (answered !== undefined && (typeof answered !== "string" || answered.trim() === "")) {
    bad("`answered` is not the user's answer as a non-blank string");
  }
  const v = { ...o, threads } as Record<string, unknown>;
  if (body === undefined) delete v["body"];
  return v as unknown as Verdicts;
}

function checkVerdicts(p: RoundPlan, v: Verdicts): void {
  if (p.reviews.length > 0 && v.body === undefined) {
    refuse("missing-verdict", "the plan lists CodeRabbit reviews of the head: answer every finding in their " +
      "bodies in `body`, or give `\"body\": []` when they hold none beyond the threads");
  }
  const missing = p.threads.filter((t) => {
    const x = v.threads[t.id];
    if (x === undefined && t.answered === true) return false; // the user's call stands: nothing to judge
    return x === undefined || !VERDICTS.includes(x.verdict) || typeof x.reply !== "string" || x.reply.trim() === "";
  }).map((t) => t.id);
  const badBody = (v.body ?? []).filter((b) => !VERDICTS.includes(b.verdict) || !SEVERITIES.includes(b.severity)
    || typeof b.reply !== "string" || b.reply.trim() === "" || typeof b.finding !== "string"
    || b.finding.trim() === "" || (b.path !== undefined && typeof b.path !== "string")).map((b) => `body: ${b.finding}`);
  if (missing.length > 0 || badBody.length > 0) {
    refuse("missing-verdict", `each thread and body finding needs a verdict (${VERDICTS.join("|")}) and a reply; ` +
      `each body finding also its severity (${SEVERITIES.join("|")}): ` + [...missing, ...badBody].join(", "));
  }
  const strong = [
    ...p.threads.filter((t) => v.threads[t.id]?.verdict === "declined" && !declinable(t)).map((t) => t.id),
    ...(v.body ?? []).filter((b) => b.verdict === "declined" && !declinable(b)).map((b) => `body: ${b.finding}`),
  ];
  if (strong.length > 0) {
    refuse("decline-needs-minor", "a Critical or Major code finding is fixed, refuted, or left open as " +
      `unconfirmed for the user, never declined: ${strong.join(", ")}`);
  }
}

export function applyRound(p: RoundPlan, v: Verdicts, cwd: string, gh: Gh, state?: string): ApplyResult {
  checkVerdicts(p, v);
  const kept = [...p.threads.filter((t) => v.threads[t.id]?.verdict === "reproduced").map((t) => t.id),
    ...(v.body ?? []).filter((b) => b.verdict === "reproduced").map((b) => `body: ${b.finding}`)];
  const fixed = p.threads.filter((t) => v.threads[t.id]?.verdict === "fixed");
  const anyFix = fixed.length > 0 || (v.body ?? []).some((b) => b.verdict === "fixed");
  const answered = v.answered !== undefined;
  // Answered already: the user's call stands, so it neither stops the round nor gets a second reply.
  const done = new Set(p.threads.filter((t) => t.answered === true).map((t) => t.id));
  const doneBody = (b: BodyVerdict): boolean => b.verdict === "reproduced"
    && (p.openBody ?? []).some((o) => o.verdict === "reproduced" && sameBody(o, b));
  const fresh = [
    ...p.threads.filter((t) => v.threads[t.id]?.verdict === "reproduced" && !done.has(t.id)).map((t) => t.id),
    ...(v.body ?? []).filter((b) => b.verdict === "reproduced" && !doneBody(b)).map((b) => `body: ${b.finding}`)];
  if (anyFix && p.cap && !answered) {
    refuse("not-converging", `round ${p.round} is the cap: a finding here is not fixed in the loop. Give it ` +
      "`reproduced` and propose a replacement for the component that kept producing findings", 5);
  }
  if (fresh.length > 0 && !answered) {
    // The loop stops before apply (user, 2026-12-07): no fix pushed, no reply,
    // so nothing contradicts the question, and CodeRabbit reviews no head that
    // changes again after the answer.
    refuse("ask-user", `${fresh.join(", ")} left \`reproduced\`: nothing was pushed or sent. Ask the user the ` +
      "round's question and stop; once they answer, put their answer in the verdicts' `answered` (and change " +
      "the verdicts it changes), plan again and apply with that file. One apply then sends everything", 5);
  }
  const head = git(cwd, "rev-parse", "HEAD");
  if (anyFix) {
    if (head === p.head || !onlyRoundCommits(cwd, p.head, head, p.round)) {
      refuse("no-fix-commit", `a fixed verdict needs commits on ${p.head.slice(0, 7)}, each with the trailer ` +
        `"${TRAILER}: ${p.round}"`);
    }
  } else if (head !== p.head) {
    refuse("commit-without-fix", `HEAD moved past the planned head ${p.head.slice(0, 7)} with no fixed verdict`);
  }

  let pushed = false;
  if (head !== p.head) {
    // Only to the repository holding the PR's head branch: a fix pushed
    // elsewhere leaves the PR as it was while its replies say "fixed". The URL
    // as configured (an insteadOf rewrite is transport, not identity).
    const to = git(cwd, "config", "--default", "", "--get", "remote.origin.pushurl")
      || git(cwd, "config", "--default", "", "--get", "remote.origin.url");
    if (!sameRepo(to, p.headRepoUrls ?? [])) {
      refuse("other-origin", `origin (${to}) is not the PR's head repository (` +
        `${(p.headRepoUrls ?? []).join(", ") || "gone"}): point origin at it, then apply again`);
    }
    git(cwd, "push", "origin", `HEAD:refs/heads/${p.branch}`);
    pushed = true;
  }
  // After the push: a push that fails (origin moved) leaves nothing in flight,
  // so a rebase and a new plan stay open.
  const body = v.body ?? [];
  if (state !== undefined) {
    mkdirSync(state, { recursive: true });
    writeFileSync(inflight(state, p.round), "");
    // Before anything is sent (a dropped apply loses nothing), as a whole new file:
    // this round's verdict on a body finding (title and path) replaces an earlier one.
    const kept = readOpenBody(state).filter((o) => !body.some((b) => b.path === o.path
      && b.finding.trim() === o.finding));
    const added = body.filter((b) => stillOpen(b.verdict)).map((b) => ({
      finding: b.finding.trim(), severity: b.severity, ...(b.path === undefined ? {} : { path: b.path }),
      round: p.round, verdict: b.verdict }));
    writeFileSync(join(state, `${OPEN_BODY}.new`), JSON.stringify([...kept, ...added], null, 1) + "\n");
    renameSync(join(state, `${OPEN_BODY}.new`), join(state, OPEN_BODY));
  }
  const now = gh.read();
  const tag = `Round ${p.round}:`;
  // Already sent = a comment carries this text's key in its signature. Not the
  // round tag (it repeats when a round lands no commit and is planned again),
  // and not the text as read (the reader's HTML-comment strip can cut it).
  // Only the agent's own comment counts: CodeRabbit or the user quoting a reply,
  // marker included, has not sent it.
  const sent = (cs: ReadonlyArray<{ role: Role; key: string | null }> | undefined, text: string): boolean =>
    cs?.some((c) => c.role === "agent" && c.key === keyOf(text)) === true;
  const label = (x: Verdict): string => x === "fixed" ? `fixed in ${head.slice(0, 7)}`
    : x === "refuted" ? "not changed: refuted" : x === "declined" ? "declined"
    : x === "reproduced" ? LEFT_OPEN
    : "not reproduced, not refuted: left open for the user";
  const out: ApplyResult = { round: p.round, head, pushed, replied: [], resolved: [], open: [], declined: [],
    reproduced: kept };
  for (const t of p.threads) {
    const x = v.threads[t.id];
    if (x === undefined || (x.verdict === "reproduced" && done.has(t.id))) {
      if (done.has(t.id)) out.open.push(t.id); // the user's call stands: no second reply
      continue;
    }
    const live = now.threads.find((y) => y.id === t.id);
    const text = `${tag} ${label(x.verdict)}.\n\n${x.reply.trim()}`;
    if (!sent(live?.comments, text)) {
      gh.reply(t.replyTo, signed(text));
      out.replied.push(t.id);
    }
    if (x.verdict === "declined") out.declined.push(t.id);
    if (t.startedBy !== "coderabbit" || x.verdict === "unconfirmed" || x.verdict === "reproduced") {
      out.open.push(t.id);
    } else {
      if (live?.isResolved !== true) gh.resolve(t.id);
      out.resolved.push(t.id);
    }
  }
  const told = body.filter((b) => !doneBody(b));
  if (told.length > 0) {
    const text = `${tag} review-body findings\n\n` + told.map((b, i) => `${i + 1}. **${b.finding.trim()}**: ` +
      `${label(b.verdict)}. ${b.reply.trim()}`).join("\n");
    if (!sent(now.comments, text)) gh.comment(signed(text));
  }
  if (body.length > 0) {
    out.declined.push(...body.filter((b) => b.verdict === "declined").map((b) => `body: ${b.finding}`));
    out.open.push(...body.filter((b) => stillOpen(b.verdict)).map((b) => `body: ${b.finding}`));
  }
  if (state !== undefined) {
    rmSync(inflight(state, p.round), { force: true });
  }
  return out;
}

// ------------------------------------------------------------------ CLI

function ghRun(args: string[]): string {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function realGh(owner: string, repo: string, n: string): Gh {
  return {
    read: () => read(owner, repo, n),
    reply: (id, body) => { ghRun(["api", "-X", "POST", `repos/${owner}/${repo}/pulls/${n}/comments/${id}/replies`, "-f", `body=${body}`]); },
    resolve: (id) => {
      ghRun(["api", "graphql", "-f", `id=${id}`, "-f",
        "query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}"]);
    },
    comment: (body) => { ghRun(["api", "-X", "POST", `repos/${owner}/${repo}/issues/${n}/comments`, "-f", `body=${body}`]); },
  };
}

function latestPlan(state: string): number {
  const ns = existsSync(state) ? readdirSync(state).map((f) => /^round-(\d+)\.json$/.exec(f)?.[1])
    .filter((x): x is string => x !== undefined).map(Number) : [];
  if (ns.length === 0) throw new RoundError(64, "no-plan", `no round-<N>.json in ${state}: run plan first`);
  return Math.max(...ns);
}

function main(argv: string[]): number {
  const [cmd, nwo, n] = argv;
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(nwo ?? "");
  if ((cmd !== "plan" && cmd !== "apply") || m?.[1] === undefined || m[2] === undefined
      || !/^[0-9]+$/.test(n ?? "") || argv.length < 3 || argv.length > (cmd === "apply" ? 4 : 3)) {
    process.stderr.write("usage: coderabbit-round.mts plan <owner>/<repo> <number>\n"
      + "       coderabbit-round.mts apply <owner>/<repo> <number> [<verdicts.json>]\n");
    return 64;
  }
  const [owner, repo, num] = [m[1], m[2], n ?? ""];
  const gh = realGh(owner, repo, num);
  try {
    const state = stateDir(git(process.cwd(), "rev-parse", "--path-format=absolute", "--git-common-dir"),
      `${owner}/${repo}`, Number(num));
    if (cmd === "plan") {
      const plan = makePlan(gh.read(), process.cwd(), state, `${owner}/${repo}`, Number(num));
      const files = { plan: join(state, `round-${plan.round}.json`) };
      process.stdout.write(JSON.stringify({ ...plan, files }, null, 1) + "\n");
      return 0;
    }
    const k = latestPlan(state);
    const plan = JSON.parse(readFileSync(join(state, `round-${k}.json`), "utf8")) as RoundPlan;
    plan.openBody ??= [];
    const vfile = join(state, `round-${k}.verdicts.json`);
    const given = argv[3];
    if (given !== undefined) {
      const text = readFileSync(given, "utf8");
      parseVerdicts(text);
      writeFileSync(vfile, text);
    }
    if (!existsSync(vfile)) {
      throw new RoundError(4, "missing-verdict",
        `round ${k} has no verdicts yet: run apply ${nwo} ${num} <verdicts.json>`);
    }
    const verdicts = parseVerdicts(readFileSync(vfile, "utf8"));
    const out = applyRound(plan, verdicts, process.cwd(), gh, state);
    process.stdout.write(JSON.stringify(out, null, 1) + "\n");
    return 0; // a `reproduced` finding left open got here only with the user's answer
  } catch (err) {
    if (err instanceof RoundError) {
      process.stdout.write(JSON.stringify({ refused: err.reason, detail: err.message }) + "\n");
      return err.exitCode;
    }
    if (err instanceof Incomplete) {
      process.stderr.write(`coderabbit-round: incomplete read: ${err.message}\n`);
      return 3;
    }
    throw err;
  }
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
