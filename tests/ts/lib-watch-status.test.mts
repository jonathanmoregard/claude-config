// node --test tests/ts/lib-watch-status.test.mts
// lib/watch-status.mts: the host-watch status file runtime/scripts/wait-for
// reads with jq. Each refusal here is a record wait-for would call invalid.
import assert from "node:assert/strict";
import { test } from "node:test";

import { renderWatchStatus } from "../../runtime/mcps/lib/watch-status.mts";

const watching = {
  state: "watching", kind: "pr", repo: "o/r", number: 7,
  watch_id: "0123456789abcdef0123456789abcdef", started_at: 1_700_000_000, timeout_s: 600,
} as const;
const done = { ...watching, state: "done", exit: 0, line: "checks passed", finished_at: 1_700_000_100 } as const;

test("renders a watching and a done record as one JSON line", () => {
  for (const status of [watching, done]) {
    const out = renderWatchStatus(status);
    assert.ok(out.endsWith("}\n") && !out.slice(0, -1).includes("\n"));
    assert.deepEqual(JSON.parse(out), status);
  }
});

test("refuses a done record wait-for would reject", () => {
  for (const bad of [
    { ...done, exit: 256 }, { ...done, exit: -1 }, { ...done, exit: 1.5 },
    { ...done, watch_id: "XYZ" }, { ...done, finished_at: -1 }, { ...done, line: 3 },
  ]) {
    assert.throws(() => renderWatchStatus(bad as never), Error, JSON.stringify(bad));
  }
});
