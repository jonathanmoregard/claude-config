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
//        made; `reframe`: it is on round code, or on a file in `reframePaths`
//        (from round 2 on: the files an earlier apply, of any round or pass,
//        declined or left unconfirmed a finding on; <dir>/unfixed-paths.json,
//        which apply adds to and plan never drops). `openBody` lists the
//        review-body findings an earlier round left open (unconfirmed, or
//        reproduced at the cap; <dir>/open-body.json):
//        they have no thread, so they stay listed until a later body verdict
//        on the same finding closes them. Prints the plan. Refuses when the
//        checkout's HEAD is not the PR's head, or CodeRabbit has not finished
//        reviewing that head.
// apply  Reads <dir>/round-<N>.json (the highest N) and the agent's verdicts
//        file, given as the last argument (anywhere: the agent's file tools
//        may not write under .git), which it copies to
//        <dir>/round-<N>.verdicts.json; without the argument, that copy (a new
//        plan drops it: a new plan needs new verdicts):
//          {"threads": {"<thread id>": {"verdict": V, "reply": "<text>", "reframe": R}},
//           "body": [{"finding": "<title>", "severity": S, "path": "<file>",
//                     "verdict": V, "reply": "<text>", "reframe": R}]}
//        V is fixed | refuted | declined | unconfirmed | reproduced (the cap
//        round only); S is CodeRabbit's
//        label on the body finding (critical | major | minor | trivial |
//        info); `path` and `reframe` are optional; R is {"cause",
//        "rootChange", "advisor"}, each a non-empty string. It checks the
//        round's rules, pushes the round's one fix-commit, replies to every thread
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
//   - a fixed thread on round code may not grow that file (non-test files):
//     a finding on an earlier round's fix is fixed by simplifying, deleting
//     or reverting, never by adding;
//   - a `fixed` or `declined` verdict on a `reframe` finding (a body finding:
//     its `path` in `reframePaths`), and every `reproduced` verdict, carries
//     a complete `reframe` (`needs-reframe`): the topwit move on that area;
//   - no `fixed` verdict in the cap round: the fixes are not converging;
//   - a push goes only to origin as configured when it is the repository
//     GitHub reports holding the PR's head branch (`other-origin` otherwise).
//   - a thread the user started is never resolved here: that is the user's.
//
// stdout: one JSON object (the plan; apply's summary; or a refusal
// {"refused": <reason>, "detail": ...}). Exit 0 done; 2 CodeRabbit has not
// reviewed the head (reason: not-reviewed | in-progress | paused |
// rate-limited); 3 incomplete GitHub read; 4 refused by a rule; 5 not
// converging (a fix in the cap round); 6 HEAD is not the PR's head; 64 usage.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync }
  from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Incomplete, keyOf, read, signed, type Report, type Role } from "./coderabbit-pr-read.mts";

export type Severity = "critical" | "major" | "minor" | "trivial" | "info";
// `reproduced`: only in the cap round, a finding that reproduced and is not
// fixed in the loop; it is answered and left open for the user.
export type Verdict = "fixed" | "refuted" | "declined" | "unconfirmed" | "reproduced";
const VERDICTS: readonly Verdict[] = ["fixed", "refuted", "declined", "unconfirmed", "reproduced"];
const SEVERITIES: readonly Severity[] = ["critical", "major", "minor", "trivial", "info"];
const CAP = 4; // the CodeRabbit loop's cap (user, 2026-12-04; ARTL's is 3): a round-4 finding is not fixed
const TRAILER = "CodeRabbit-Round";

export interface PlanThread {
  id: string; replyTo: number; path: string | null; line: number | null; severity: Severity;
  title: string; startedBy: Role; isOutdated: boolean; onRoundCode: boolean; reframe: boolean;
}
export interface RoundPlan {
  repo: string; pr: number; round: number; cap: boolean; head: string; branch: string; base: string;
  headRepoUrls: string[]; threads: PlanThread[]; reviews: Array<{ id: number; state: string; body: string }>;
  openBody: OpenBody[]; reframePaths: string[];
}
/** A review-body finding an earlier round left open for the user (unconfirmed, or
 *  reproduced at the cap). It has no thread to stay open on, so the round record
 *  keeps it until a later body verdict on the same finding closes it. */
export interface OpenBody { finding: string; severity: Severity; path?: string; round: number }
const OPEN_BODY = "open-body.json";
const stillOpen = (v: Verdict): boolean => v === "unconfirmed" || v === "reproduced";
/** The files an earlier apply, of any round or pass, declined or left unconfirmed a finding on.
 *  apply adds to it and plan never drops it: a replan in the same round keeps them. */
const UNFIXED_PATHS = "unfixed-paths.json";
const unfixed = (v: Verdict | undefined): boolean => v === "declined" || v === "unconfirmed";
function readUnfixedPaths(state: string): string[] {
  const f = join(state, UNFIXED_PATHS);
  if (!existsSync(f)) return [];
  const got: unknown = JSON.parse(readFileSync(f, "utf8"));
  if (!Array.isArray(got) || got.some((x) => typeof x !== "string")) {
    throw new RoundError(4, "bad-state", `${f} is not a list of paths`);
  }
  return got as string[];
}
/** VALUE as STATE's file NAME, replaced whole: an interrupted write leaves the old file or the new. */
function replaceFile(state: string, name: string, value: unknown): void {
  writeFileSync(join(state, `${name}.new`), JSON.stringify(value, null, 1) + "\n");
  renameSync(join(state, `${name}.new`), join(state, name));
}
function readOpenBody(state: string): OpenBody[] {
  const f = join(state, OPEN_BODY);
  if (!existsSync(f)) return [];
  const got: unknown = JSON.parse(readFileSync(f, "utf8"));
  if (!Array.isArray(got)) throw new RoundError(4, "bad-state", `${f} is not a list`);
  return got as OpenBody[];
}
/** Why another fix on the same area is not one more patch: what the `topwit` skill and the
 *  `advisor`'s CONSULT dispatch found, recorded in the verdict that acts on it. */
export interface Reframe { cause: string; rootChange: string; advisor: string }
export interface Verdicts {
  threads: Record<string, { verdict: Verdict; reply: string; reframe?: Reframe }>;
  body?: BodyVerdict[];
}
export interface BodyVerdict {
  finding: string; severity: Severity; path?: string; verdict: Verdict; reply: string; reframe?: Reframe;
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

/** The commits on this branch (since origin/<base>) that a CodeRabbit round made. */
function roundCommits(cwd: string, base: string): Set<string> {
  try {
    git(cwd, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}`);
  } catch {
    throw new RoundError(6, "no-base-ref",
      `the checkout has no origin/${base} to count round commits from: git fetch origin ${base}, then plan again`);
  }
  const out = git(cwd, "log", `--format=%H %(trailers:key=${TRAILER},valueonly,separator=%x2C)`,
    `origin/${base}..HEAD`);
  return new Set(out.split("\n").map((l) => l.trim().split(" ")).filter((p) => p.length > 1 && p[1] !== "")
    .map((p) => p[0] ?? ""));
}

function blamedCommits(cwd: string, path: string, start: number, end: number): Set<string> {
  let out: string;
  try {
    out = git(cwd, "blame", "--porcelain", "-L", `${start},${end}`, "HEAD", "--", path);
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
  const head = git(cwd, "rev-parse", "HEAD");
  if (head !== r.headRefOid) {
    throw new RoundError(6, "head-mismatch",
      `checkout HEAD ${head.slice(0, 7)} is not the PR head ${r.headRefOid.slice(0, 7)}: pull or push first`);
  }
  const ours = roundCommits(cwd, r.baseRefName);
  const round = ours.size + 1;
  const reframePaths = round >= 2 ? readUnfixedPaths(state) : []; // a first fix is not a second fix
  const threads: PlanThread[] = [];
  for (const t of r.threads) {
    if (t.isResolved || (t.startedBy !== "coderabbit" && t.startedBy !== "user")) continue;
    const first = t.comments[0];
    if (first === undefined) continue;
    let onRoundCode = false;
    if (!t.isOutdated && t.path !== null && t.line !== null) {
      const hit = blamedCommits(cwd, t.path, t.startLine ?? t.line, t.line);
      onRoundCode = [...hit].some((sha) => ours.has(sha));
    }
    threads.push({
      id: t.id, replyTo: first.databaseId, path: t.path, line: t.line, severity: severityOf(first.body),
      title: titleOf(first.body), startedBy: t.startedBy, isOutdated: t.isOutdated, onRoundCode,
      reframe: onRoundCode || (t.path !== null && reframePaths.includes(t.path)),
    });
  }
  const reviews = r.reviews.filter((x) => x.role === "coderabbit" && x.commitId === head && x.body !== "")
    .map((x) => ({ id: x.id, state: x.state, body: x.body }));
  const plan: RoundPlan = {
    repo, pr, round, cap: round >= CAP, head, branch: r.headRefName, base: r.baseRefName,
    headRepoUrls: r.headRepoUrls, threads, reviews,
    openBody: readOpenBody(state), reframePaths,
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

const isTest = (p: string): boolean =>
  /(^|\/)(tests?|__tests__|spec)\//.test(p) || /(^|\/)test_[^/]*$|_test\.[a-z]+$|\.(test|spec)\.[a-z]+$/.test(p);

const declinable = (t: { severity: Severity; path?: string | null }): boolean =>
  t.severity === "minor" || t.severity === "trivial" || t.severity === "info" || (t.path ?? "").endsWith(".md");

// The move that breaks a loop of fixes stacking on one root cause.
const TOPWIT = "invoke the `topwit` skill and consult the `advisor` agent (prompt opening `CONSULT dispatch`) " +
  "for the topwit move on that area: the framing in which the defect cannot occur";

const complete = (r: unknown): boolean => typeof r === "object" && r !== null
  && (["cause", "rootChange", "advisor"] as const).every((k) => {
    const x = (r as Record<string, unknown>)[k];
    return typeof x === "string" && x.trim() !== "";
  });

/** A verdict that acts on a finding needing a reframe, or leaves one reproduced at the cap, without a complete reframe. */
const unframed = (needs: boolean, x: { verdict: Verdict; reframe?: unknown }): boolean =>
  (x.verdict === "reproduced" || (needs && (x.verdict === "fixed" || x.verdict === "declined"))) && !complete(x.reframe);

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
  if (kept.length > 0 && !p.cap) {
    refuse("reproduced-before-cap", `round ${p.round} is not the cap: a reproduced finding is fixed in this ` +
      `round's commit (verdict fixed): ${kept.join(", ")}`);
  }
  const fixed = p.threads.filter((t) => v.threads[t.id]?.verdict === "fixed");
  const anyFix = fixed.length > 0 || (v.body ?? []).some((b) => b.verdict === "fixed");
  if (anyFix && p.cap) {
    refuse("not-converging", `round ${p.round} is the cap: a finding here is not fixed in the loop. Group the ` +
      `reproduced findings by area; for each area, ${TOPWIT}. Give each finding the verdict reproduced with ` +
      "that reframe, and stop with a redesign proposal", 5);
  }
  // A plan saved before `reframe` existed has no flag: derive it from what it does have.
  const needs = (t: PlanThread): boolean => t.reframe ?? (t.onRoundCode && p.round >= 2);
  const bare = [
    ...p.threads.filter((t) => { const x = v.threads[t.id]; return x !== undefined && unframed(needs(t), x); })
      .map((t) => t.id),
    ...(v.body ?? []).filter((b) => unframed(b.path !== undefined && p.reframePaths.includes(b.path), b))
      .map((b) => `body: ${b.finding}`),
  ];
  if (bare.length > 0) {
    refuse("needs-reframe", `${p.cap ? "these findings reproduced at the cap, or sit" : "these findings sit"} on ` +
      "code an earlier round's fix wrote, or in a file where an earlier round declined or left unconfirmed a " +
      "finding: another patch there stacks on an unaddressed root cause. " +
      `${TOPWIT}; then ${p.cap ? "propose the redesign" : "fix at the root"}, and give each verdict ` +
      '"reframe": {"cause", "rootChange", "advisor"} (each non-empty: the root cause, the change at the root, ' +
      `the advisor's answer): ${bare.join(", ")}`);
  }
  const head = git(cwd, "rev-parse", "HEAD");
  if (anyFix) {
    const parent = head === p.head ? "" : git(cwd, "rev-parse", "HEAD^");
    const trailer = git(cwd, "log", "-1", `--format=%(trailers:key=${TRAILER},valueonly)`).trim();
    if (parent !== p.head || trailer !== String(p.round)) {
      refuse("no-fix-commit", `a fixed verdict needs exactly one commit on ${p.head.slice(0, 7)} with the trailer ` +
        `"${TRAILER}: ${p.round}"`);
    }
    const grows = fixed.filter((t) => t.onRoundCode && t.path !== null && !isTest(t.path)).filter((t) => {
      const [added = "0", removed = "0"] = git(cwd, "diff", "--numstat", p.head, head, "--", t.path ?? "").split("\t");
      return Number(added) > Number(removed);
    });
    if (grows.length > 0) {
      refuse("fix-adds-to-round-code", "these findings sit on code an earlier round's fix wrote, and the fix " +
        "grows that file: rewrite, simplify, delete or revert the earlier addition; never add: " +
        grows.map((t) => `${t.id} (${t.path})`).join(", "));
    }
  } else if (head !== p.head) {
    refuse("commit-without-fix", `HEAD moved past the planned head ${p.head.slice(0, 7)} with no fixed verdict`);
  }

  let pushed = false;
  let before: Report | null = null;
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
    // Read before the push: right after it, GitHub's head flips mid-read and the
    // read fails. Nothing read here depends on the pushed commit.
    before = gh.read();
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
      round: p.round }));
    replaceFile(state, OPEN_BODY, [...kept, ...added]);
    replaceFile(state, UNFIXED_PATHS, [...new Set([...readUnfixedPaths(state),
      ...p.threads.filter((t) => unfixed(v.threads[t.id]?.verdict)).flatMap((t) => t.path ?? []),
      ...body.filter((b) => unfixed(b.verdict)).flatMap((b) => b.path ?? [])])].sort());
  }
  const now = before ?? gh.read();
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
    : x === "reproduced" ? `reproduced, not fixed: round ${p.round} is the cap; left open for the user`
    : "not reproduced, not refuted: left open for the user";
  const out: ApplyResult = { round: p.round, head, pushed, replied: [], resolved: [], open: [], declined: [],
    reproduced: kept };
  for (const t of p.threads) {
    const x = v.threads[t.id];
    if (x === undefined) continue;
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
  if (body.length > 0) {
    const text = `${tag} review-body findings\n\n` + body.map((b, i) => `${i + 1}. **${b.finding.trim()}**: ` +
      `${label(b.verdict)}. ${b.reply.trim()}`).join("\n");
    if (!sent(now.comments, text)) gh.comment(signed(text));
    out.declined.push(...body.filter((b) => b.verdict === "declined").map((b) => `body: ${b.finding}`));
    out.open.push(...body.filter((b) => stillOpen(b.verdict)).map((b) => `body: ${b.finding}`));
  }
  if (state !== undefined) rmSync(inflight(state, p.round), { force: true });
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
    plan.reframePaths ??= [];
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
    return out.reproduced.length > 0 ? 5 : 0; // the cap round: not converging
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
