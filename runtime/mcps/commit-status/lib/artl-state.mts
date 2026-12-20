// The artl/claude-advisor status of each reviewed commit.
//
// A verdict counts only when a `started` record has the same nonce AND the
// same agent_id: the advisor that submitted it also opened the review, so a
// parent cannot open one itself and hand the nonce on.
//   failure: any counted verdict blocks. Sticky for the commit, so re-rolling
//            the reviewer cannot clear it; a new commit can.
//   success: counted verdicts exist and none blocks.
//   pending: started records exist and no verdict counts.
import type { StartedRecord, VerdictRecord } from "./records.mts";
import { byCommit, desired, latest, type DesiredStatus } from "./status.mts";

export const ARTL_CONTEXT = "artl/claude-advisor";

type Review = StartedRecord | VerdictRecord;

export function artlStatuses(records: readonly Review[]): DesiredStatus[] {
  const out: DesiredStatus[] = [];
  for (const { repo, sha, records: rs } of byCommit(records, (r) => r.sha).values()) {
    const opened = new Set(rs.filter((r) => r.kind === "started").map((r) => `${r.nonce}\0${r.agent_id}`));
    const counted = rs.filter((r): r is VerdictRecord => r.kind === "verdict" && opened.has(`${r.nonce}\0${r.agent_id}`));
    const blocking = counted.filter((v) => v.n_blocking > 0 || v.verdict === "BLOCKS");
    const decisive = latest(blocking) ?? latest(counted);
    if (decisive) {
      out.push(desired(repo, sha, ARTL_CONTEXT, blocking.length > 0 ? "failure" : "success",
        `${decisive.verdict} · ${decisive.n_blocking} blocking · ${counted.length} reviews · diff ${decisive.diff_sha256.slice(0, 8)}`));
      continue;
    }
    const start = latest(rs.filter((r) => r.kind === "started"));
    if (start) {
      out.push(desired(repo, sha, ARTL_CONTEXT, "pending", `review started, no verdict yet · diff ${start.diff_sha256.slice(0, 8)}`));
    }
  }
  return out;
}
