// Watches: a status that cannot be published must not take the broker down.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { Watches } from "../../runtime/mcps/git-broker/watch.mts";

const watching = (id: string) => ({ state: "watching" as const, kind: "pr", repo: "o/r", number: 1, watch_id: id, started_at: 1, timeout_s: 60 });

test("a finished watch whose status file was removed does not raise an unhandled rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-"));
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown): void => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const path = join(dir, "pr-1.json");
    const watches = new Watches();
    watches.start("k", ["/bin/sh", "-c", "sleep 0.3"], {}, path, watching("a".repeat(32)));
    // The directory goes away while the watch runs: the publish at its end cannot write.
    rmSync(dir, { recursive: true, force: true });
    await sleep(800);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a watch replaced while it ends leaves the newer status alone and raises nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-"));
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown): void => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const path = join(dir, "pr-1.json");
    const newer = ".pr-1.json." + "b".repeat(32);
    writeFileSync(join(dir, newer), "{}");
    const watches = new Watches();
    watches.start("k", ["/bin/sh", "-c", "sleep 0.3"], {}, path, watching("a".repeat(32)));
    rmSync(path, { force: true });
    symlinkSync(newer, path);
    await sleep(800);
    assert.deepEqual(unhandled, []);
    assert.ok(existsSync(join(dir, newer)));
  } finally {
    process.off("unhandledRejection", onUnhandled);
    rmSync(dir, { recursive: true, force: true });
  }
});
