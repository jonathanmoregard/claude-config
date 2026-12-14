// Follows one flash broker run: prints each new complete line of its events
// file and exits after the final one (✅ Flash complete or ❌). Runs inside
// the session sandbox and only reads.
// Usage: node watch.mts <events file>
import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Just under Monitor's 30 min cap. The broker keeps every unit's whole life
// (RuntimeMaxSec plus the stop timeout) inside this, so when the watcher gives
// up the unit is gone too.
export const WATCH_DEADLINE_S = 1750;
const POLL_MS = 300;

export function isFinal(line: string): boolean {
  return line.startsWith("✅ Flash complete") || line.startsWith("❌");
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function main(events: string): number {
  const deadline = Date.now() + WATCH_DEADLINE_S * 1000;
  let offset = 0;
  let pending = "";
  while (Date.now() < deadline) {
    let fd: number | undefined;
    try {
      fd = openSync(events, "r");
      const size = fstatSync(fd).size;
      if (size > offset) {
        const buf = Buffer.alloc(size - offset);
        const got = readSync(fd, buf, 0, buf.length, offset);
        offset += got;
        pending += buf.subarray(0, got).toString("utf8");
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          process.stdout.write(line + "\n");
          if (isFinal(line)) return 0;
        }
      }
    } catch {
      // Not there yet, or unreadable for a moment: try again.
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    sleepMs(POLL_MS);
  }
  process.stdout.write(`❌ no final word from the flasher in ${WATCH_DEADLINE_S}s; the unit has been stopped by now. See ${events} and the run's flash.log\n`);
  return 0;
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const events = process.argv[2];
  if (!events) {
    process.stderr.write("usage: watch.mts <events file>\n");
    process.exit(2);
  }
  process.exit(main(events));
}
