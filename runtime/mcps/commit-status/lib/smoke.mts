// The smoke/feature-vm status of each smoke-tested commit.
//
// The same join as artl: a smoke verdict counts only when a smoke_started
// record has the same nonce AND the same agent_id.
//   failure: any counted verdict is FAIL. Sticky for the commit.
//   success: otherwise, a counted verdict is PASS.
// The description is the deciding verdict's summary.
import type { SmokeStartedRecord, SmokeVerdictRecord } from "./records.mts";
import { byCommit, desired, latest, type DesiredStatus } from "./status.mts";

export const SMOKE_CONTEXT = "smoke/feature-vm";

type Smoke = SmokeStartedRecord | SmokeVerdictRecord;

export function smokeStatuses(records: readonly Smoke[]): DesiredStatus[] {
  const out: DesiredStatus[] = [];
  for (const { repo, sha, records: rs } of byCommit(records, (r) => r.sha).values()) {
    const opened = new Set(rs.filter((r) => r.kind === "smoke_started").map((r) => `${r.nonce}\0${r.agent_id}`));
    const counted = rs.filter((r): r is SmokeVerdictRecord => r.kind === "smoke_verdict" && opened.has(`${r.nonce}\0${r.agent_id}`));
    const failed = counted.filter((v) => v.verdict === "FAIL");
    const decisive = latest(failed) ?? latest(counted);
    if (decisive) out.push(desired(repo, sha, SMOKE_CONTEXT, failed.length > 0 ? "failure" : "success", decisive.summary));
  }
  return out;
}
