// Read a pull request's CodeRabbit review state for addressing-coderabbit-review.
//
// usage: /etc/profiles/per-user/jonathan/bin/node coderabbit-pr-read.mts <owner>/<repo> <number>
// (coderabbit-round.mts imports read() from here: one reader, one filter.)
//
// Prints one JSON object (Report, below) on stdout; exit 0. Exit 3 when a read
// failed or came back incomplete: never a partial report that looks whole.
//
// Only three authors' text is ever printed (the user's standing decision,
// 2026-12-03: "only read comments/prs from coderabbit, me, and the agent bot
// app acc"), matched on login AND account type, so a User account named like
// the bot is not the bot. Everyone else's text is dropped here, before it can
// reach an agent's context; only how many items were dropped is reported.
// Every printed body has its HTML comments removed (hidden instructions live
// there), after `signed` and `key` recorded the agent's signature: an HTML
// comment carrying the sha256 of the text it signs (`signed()` below), so a
// rerun finds what it already posted by key, never by comparing stripped text.
//
// Whether CodeRabbit is done with the head is derived here, once, so every
// caller judges it the same way: `headReviewed` (a CodeRabbit review whose
// commit is the head, not a bare COMMENTED reply inside a thread; or, for a
// review that posts no review object, its summary comment's coverage marker
// naming the head as the commit it reviewed: a typed record, never its prose),
// `pausedAtHead` (its "Reviews paused" notice names the head as "Latest commit,
// not reviewed"), `inProgress` (its "review in progress" notice), and
// `limitNotices` (rate or review limit). CodeRabbit edits these notices into
// its summary comment, so each carries `updatedAt`, not only `createdAt`.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type Role = "coderabbit" | "user" | "agent";

const ALLOWED: ReadonlyArray<{ login: string; type: "Bot" | "User"; role: Role }> = [
  { login: "coderabbitai", type: "Bot", role: "coderabbit" },
  { login: "jonathanmoregard", type: "User", role: "user" },
  { login: "claude-code-dev-box", type: "Bot", role: "agent" },
];
const SIGNATURE = /<!-- claude-agent-reply(?: key=([0-9a-f]{64}))? -->/g;
export const keyOf = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** The body to post for `text`: the text, then the signature carrying its key. */
export const signed = (text: string): string => `${text}\n\n<!-- claude-agent-reply key=${keyOf(text)} -->`;
// CodeRabbit's notices that it will not review now: a stop, never a pass.
// Only the notice's own wording: a summary that merely mentions a limit is none.
const LIMIT = /rate limit exceeded|exceeded the limit for the number of (commits|files|reviews)/i;
// Its markers sit in HTML comments, so these are matched before stripping.
const IN_PROGRESS = /review in progress by coderabbit\.ai|currently processing new changes/i;
const COVERAGE = /<!-- final_review_risk_coverage:(\{[^<>]*\}) -->/;

/** The commit a CodeRabbit summary's coverage marker says it reviewed, or null. */
function coveredBy(raw: string): string | null {
  const m = COVERAGE.exec(raw);
  if (m?.[1] === undefined) return null;
  let cover: unknown;
  try {
    cover = JSON.parse(m[1]);
  } catch {
    return null;
  }
  const c = typeof cover === "object" && cover !== null ? cover as Record<string, unknown> : {};
  return c["kind"] === "reviewed" && typeof c["coveredCommitId"] === "string" ? c["coveredCommitId"] : null;
}

export interface Text { role: Role; signed: boolean; key: string | null; body: string }
export interface ThreadComment extends Text { databaseId: number; url: string }
export interface Thread {
  id: string; isResolved: boolean; isOutdated: boolean; path: string | null; line: number | null;
  startLine: number | null; startedBy: Role; comments: ThreadComment[];
}
export interface Review extends Text { id: number; state: string; commitId: string; submittedAt: string }
export interface IssueComment extends Text { id: number; createdAt: string; updatedAt: string; url: string }
export interface Report {
  headRefOid: string; headRefName: string; baseRefName: string; reviewDecision: string | null;
  /** GitHub's URLs (https, ssh) for the repository holding the PR's head branch; none once it is gone. */
  headRepoUrls: string[];
  headReviewed: boolean; pausedAtHead: boolean; inProgress: boolean;
  threads: Thread[]; reviews: Review[]; comments: IssueComment[];
  limitNotices: Array<{ id: number; createdAt: string; updatedAt: string }>;
  dropped: { threads: number; threadComments: number; reviews: number; comments: number };
}

export class Incomplete extends Error {}

function role(login: unknown, type: unknown): Role | null {
  if (typeof login !== "string" || typeof type !== "string") return null;
  const bare = login.replace(/\[bot\]$/, "");
  return ALLOWED.find((a) => a.login === bare && a.type === type)?.role ?? null;
}

export function text(r: Role, raw: unknown): Text {
  const body = typeof raw === "string" ? raw : "";
  const sig = [...body.matchAll(SIGNATURE)].at(-1); // appended last: a quoted one comes earlier
  return { role: r, signed: sig !== undefined, key: sig?.[1] ?? null,
    body: body.replace(/<!--[\s\S]*?-->/g, "").trim() };
}

function gh(args: string[]): string {
  try {
    return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    throw new Incomplete(`gh ${args.slice(0, 2).join(" ")} failed: ${String(err).slice(0, 300)}`);
  }
}

/** gh's answer as JSON; anything else is an incomplete read, never a crash. */
function json(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Incomplete(`${what} is not JSON: ${text.slice(0, 120)}`);
  }
}

function obj(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Incomplete(`unexpected ${what}`);
  return v as Record<string, unknown>;
}

function rows(path: string): Array<Record<string, unknown>> {
  const out = gh(["api", path, "--paginate", "--jq", ".[] | tojson"]);
  return out.split("\n").filter((l) => l.trim() !== "").map((l) => obj(json(l, path), path));
}

const THREADS = `query($o:String!,$r:String!,$n:Int!,$endCursor:String){repository(owner:$o,name:$r){
pullRequest(number:$n){headRefOid headRefName baseRefName headRepository{url sshUrl} reviewDecision
reviewThreads(first:100,after:$endCursor){
pageInfo{hasNextPage endCursor} nodes{id isResolved isOutdated path line startLine comments(first:100){
pageInfo{hasNextPage} nodes{databaseId url body author{login __typename}}}}}}}}`;

const HEAD = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){
pullRequest(number:$n){headRefOid}}}`;

function headNow(owner: string, repo: string, n: string): string {
  const page = obj(json(gh(["api", "graphql", "-f", `o=${owner}`, "-f", `r=${repo}`, "-F", `n=${n}`,
    "-f", `query=${HEAD}`]), "graphql answer"), "graphql answer");
  if (page["errors"] !== undefined) throw new Incomplete("graphql errors in the head read");
  const pr = obj(obj(obj(page["data"], "data")["repository"], "repository")["pullRequest"], "pullRequest");
  return String(pr["headRefOid"] ?? "");
}

export function read(owner: string, repo: string, n: string): Report {
  const report: Report = {
    headRefOid: "", headRefName: "", baseRefName: "", headRepoUrls: [], reviewDecision: null, headReviewed: false,
    pausedAtHead: false, inProgress: false,
    threads: [], reviews: [], comments: [], limitNotices: [],
    dropped: { threads: 0, threadComments: 0, reviews: 0, comments: 0 },
  };
  // Evidence of completion first, then what it vouches for: CodeRabbit edits
  // its coverage marker into the summary after the review object and its
  // threads land (#151: 4-5 s after, on all five reviews), so a marker read
  // first brings its review bodies and threads into the reads that follow.
  const bot: string[] = [];
  for (const c of rows(`repos/${owner}/${repo}/issues/${n}/comments`)) {
    const u = obj(c["user"] ?? {}, "comment user");
    const who = role(u["login"], u["type"]);
    if (who === null) { report.dropped.comments++; continue; }
    const raw = typeof c["body"] === "string" ? c["body"] : "";
    const t = text(who, raw);
    const id = Number(c["id"]);
    const createdAt = String(c["created_at"] ?? "");
    const updatedAt = String(c["updated_at"] ?? createdAt);
    report.comments.push({ ...t, id, createdAt, updatedAt, url: String(c["html_url"] ?? "") });
    if (who !== "coderabbit") continue;
    if (LIMIT.test(t.body)) report.limitNotices.push({ id, createdAt, updatedAt });
    if (IN_PROGRESS.test(raw)) report.inProgress = true;
    bot.push(raw);
  }
  // Reviews are read before the threads: a review that lands during the read
  // then brings its threads along. Read after them, it would count the head
  // as reviewed with none of its threads in the report.
  for (const r of rows(`repos/${owner}/${repo}/pulls/${n}/reviews`)) {
    const u = obj(r["user"] ?? {}, "review user");
    const who = role(u["login"], u["type"]);
    if (who === null) { report.dropped.reviews++; continue; }
    report.reviews.push({
      ...text(who, r["body"]), id: Number(r["id"]), state: String(r["state"] ?? ""),
      commitId: String(r["commit_id"] ?? ""), submittedAt: String(r["submitted_at"] ?? ""),
    });
  }
  let cursor: string | null = null;
  for (;;) {
    const args = ["api", "graphql", "-f", `o=${owner}`, "-f", `r=${repo}`, "-F", `n=${n}`,
      "-f", `query=${THREADS}`];
    if (cursor !== null) args.push("-f", `endCursor=${cursor}`);
    const page = obj(json(gh(args), "graphql answer"), "graphql answer");
    if (page["errors"] !== undefined) throw new Incomplete("graphql errors in the thread read");
    const pr = obj(obj(obj(page["data"], "data")["repository"], "repository")["pullRequest"], "pullRequest");
    const head = String(pr["headRefOid"] ?? "");
    if (cursor !== null && head !== report.headRefOid) throw new Incomplete("head moved between thread pages");
    report.headRefOid = head;
    report.headRefName = String(pr["headRefName"] ?? "");
    report.baseRefName = String(pr["baseRefName"] ?? "");
    const hr = pr["headRepository"];
    report.headRepoUrls = hr === null || typeof hr !== "object" ? [] : ["url", "sshUrl"]
      .map((k) => (hr as Record<string, unknown>)[k]).filter((u): u is string => typeof u === "string" && u !== "");
    report.reviewDecision = typeof pr["reviewDecision"] === "string" && pr["reviewDecision"] !== ""
      ? pr["reviewDecision"] : null;
    const conn = obj(pr["reviewThreads"], "reviewThreads");
    for (const t of conn["nodes"] as unknown[]) {
      const th = obj(t, "thread");
      const cs = obj(th["comments"], "thread comments");
      const long = obj(cs["pageInfo"], "pageInfo")["hasNextPage"] === true;
      const kept: ThreadComment[] = [];
      let first: Role | null | undefined;
      for (const c of cs["nodes"] as unknown[]) {
        const cm = obj(c, "comment");
        const a = obj(cm["author"] ?? {}, "author");
        const r = role(a["login"], a["__typename"]);
        if (first === undefined) first = r;
        if (r === null) { report.dropped.threadComments++; continue; }
        kept.push({ ...text(r, cm["body"]), databaseId: Number(cm["databaseId"]), url: String(cm["url"] ?? "") });
      }
      if (first === null || first === undefined) { report.dropped.threads++; continue; }
      // Only a thread that is kept must be whole: an outsider's long thread is
      // dropped like any other of theirs, not a reason to fail the read.
      if (long) throw new Incomplete(`thread ${String(th["id"])} has over 100 comments`);
      report.threads.push({
        id: String(th["id"]), isResolved: th["isResolved"] === true, isOutdated: th["isOutdated"] === true,
        path: typeof th["path"] === "string" ? th["path"] : null,
        line: typeof th["line"] === "number" ? th["line"] : null,
        startLine: typeof th["startLine"] === "number" ? th["startLine"] : null, startedBy: first, comments: kept,
      });
    }
    const info = obj(conn["pageInfo"], "pageInfo");
    if (info["hasNextPage"] !== true) break;
    const next = info["endCursor"];
    if (typeof next !== "string" || next === cursor) throw new Incomplete("thread pagination stalled");
    cursor = next;
  }
  // The head is known from the thread read; the summary is judged against it.
  const head = report.headRefOid;
  report.pausedAtHead = head !== "" && bot.some((raw) => raw.includes(`Latest commit, not reviewed: ${head}`));
  const coveredAtHead = head !== "" && bot.some((raw) => coveredBy(raw) === head);
  // The head is checked again last: a
  // push in between would let pausedAtHead describe a head the PR no longer
  // has. A push after the reviews read leaves headReviewed false: no review of
  // the new head was read.
  const now = headNow(owner, repo, n);
  if (now !== report.headRefOid) {
    throw new Incomplete(`head moved during the read (${report.headRefOid.slice(0, 7)} -> ${now.slice(0, 7)}); read again`);
  }
  report.headReviewed = coveredAtHead || report.reviews.some((r) => r.role === "coderabbit" &&
    r.commitId === report.headRefOid && (r.state !== "COMMENTED" || r.body !== ""));
  return report;
}

function main(argv: string[]): number {
  const [nwo, n] = argv;
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(nwo ?? "");
  if (m === null || m[1] === undefined || m[2] === undefined || !/^[0-9]+$/.test(n ?? "")) {
    process.stderr.write("usage: coderabbit-pr-read.mts <owner>/<repo> <number>\n");
    return 64;
  }
  try {
    process.stdout.write(JSON.stringify(read(m[1], m[2], n ?? ""), null, 1) + "\n");
    return 0;
  } catch (err) {
    if (err instanceof Incomplete || err instanceof SyntaxError) {
      process.stderr.write(`coderabbit-pr-read: incomplete read: ${err.message}\n`);
      return 3;
    }
    throw err;
  }
}

// Run as a script, not imported. Real paths: ~/.claude/scripts is a symlink,
// and import.meta.url names the target while argv[1] names the link.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
