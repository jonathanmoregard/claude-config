// What a campaign leaves on disk: reading it back, scrubbing it, redacting it, pruning it.
//
// Everything under a campaign's out/ was writable by scenario code, so nothing
// there is followed if it is a symlink, only regular files are read, and only so
// much of them. The unit is SIGKILLed on cancel and at RuntimeMaxSec, which
// skips the harness's own per-run scrub, so the broker scrubs every run itself.
import {
  chmodSync, closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, readdirSync, readSync, rmSync, writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as z from "zod";

import { run } from "../lib/run.mts";
import { type Host, TAG } from "./policy.mts";
import { UNIT_PREFIX, unitState } from "./unit.mts";

/** The deployed harness beside this server, not a campaign's checkout: `scrub` must
 * exist whenever this code does, and that checkout is deleted. */
export const SCRUBBER = fileURLToPath(new URL("../../scripts/agent-e2e/agent_e2e.py", import.meta.url));
export const SCRUB_REPORT_LINES = 10;
const SCRUB_REPORT_CHARS = 4000;
const SCRUBBED_MARK = "scrubbed";
const REPORTED_MARK = "scrub-reported";
const LOGS = ["harness.out", "harness.err"];
const LOG_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_SCAN_CHARS = 8 * 1024 * 1024;
const MAX_READ_BYTES = 256 * 1024;
const RETAIN_MS = 7 * 86400 * 1000;
// Node's fs.constants lacks it; Linux's value on every architecture this runs on.
const O_PATH = 0o10000000;

/** The text is NOT known to be clean. Never carries the text. */
export class ScanError extends Error {}

const Redacted = z.object({ texts: z.tuple([z.string()]) });

/** TEXT with every secret replaced, by the `secret-redact` CLI (gitleaks with pinned
 * rules, the engine every redaction in this config uses). Throws ScanError. */
export async function secretRedact(h: Host, text: string): Promise<string> {
  const cli = h.tools["secret-redact"];
  if (text.length > MAX_SCAN_CHARS) throw new ScanError(`the output is past the ${MAX_SCAN_CHARS}-character scan limit`);
  let r;
  try {
    r = await run(cli, [], { input: JSON.stringify({ texts: [text], timeout: 120 }), timeoutMs: 121_000 });
  } catch {
    throw new ScanError(`${cli} could not run`);
  }
  if (r.exitCode !== 0) throw new ScanError(`${cli} ${r.timedOut ? "timed out" : `exited ${r.exitCode ?? r.signal}`}: ${r.stderr.trim().slice(-300)}`);
  try {
    return Redacted.parse(JSON.parse(r.stdout)).texts[0];
  } catch {
    throw new ScanError(`${cli} wrote no readable result`);
  }
}

const errno = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? String(e);

/** At most LIMIT bytes (the last ones, when TAIL) of ROOT/REL, "" when it is not there.
 * Each component is opened beneath the last one's descriptor, never through a link. */
export function readBeneath(root: string, rel: string, { limit = MAX_READ_BYTES, tail = true } = {}): string {
  const dir = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;
  const fds: number[] = [];
  const beneath = (name: string, flags: number): number => {
    fds.push(openSync(fds.length ? `/proc/self/fd/${fds.at(-1)}/${name}` : name, flags));
    return fds.at(-1)!;
  };
  try {
    beneath(root, dir);
    const parts = rel.split("/");
    const name = parts.pop()!;
    for (const d of parts) beneath(d, dir);
    const fd = beneath(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) return `[${rel}: not a regular file; not read]`;
    const buf = Buffer.alloc(Math.min(limit, st.size));
    const n = readSync(fd, buf, 0, buf.length, tail ? Math.max(0, st.size - limit) : 0);
    return buf.subarray(0, n).toString("utf8");
  } catch (e) {
    return errno(e) === "ENOENT" ? "" : `[${rel}: not read: ${errno(e)}]`;
  } finally {
    fds.forEach((fd) => closeSync(fd));
  }
}

/** chmod the directory PATH itself, never through a link at PATH: O_PATH opens it
 * whatever its mode, and /proc/self/fd then names that very inode. */
function setDirMode(path: string, mode: number): void {
  const fd = openSync(path, O_PATH | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    chmodSync(`/proc/self/fd/${fd}`, mode);
  } finally {
    closeSync(fd);
  }
}

function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Strips account material from every run dir under RUNS with the harness's own
 * `scrub`, which must redact: a file it cannot scan is withheld. Returns an
 * error report, or "" when clean; never throws. The report names at most
 * SCRUB_REPORT_LINES entries: it leads the response, which is cut at a limit.
 */
export async function scrubRuns(h: Host, runs: string, { scrubber = SCRUBBER, timeoutSec = 600 } = {}): Promise<string> {
  if (!lexists(runs)) return "";
  let r;
  try {
    if ((lstatSync(runs).mode & 0o7777) === 0) setDirMode(runs, 0o700);
    r = await run(h.tools.python3, ["-I", scrubber, "scrub", "--require-redaction", runs],
      { env: { PATH: h.policy.path.join(":"), LANG: "C.UTF-8" }, timeoutMs: timeoutSec * 1000 });
  } catch (e) {
    r = { failed: errno(e) };
  }
  if ("failed" in r || r.timedOut || r.exitCode === undefined) {
    // Killed mid-walk, the scrub leaves the files it never reached unscanned:
    // RUNS stays locked until a later scrub gets through it.
    let locked = "locked (mode 000) until a later scrub completes";
    try {
      setDirMode(runs, 0);
    } catch (e) {
      locked = `and could not be locked: ${errno(e)}`;
    }
    return `${TAG} scrub of ${runs} failed: ${"failed" in r ? r.failed : r.timedOut ? "timed out" : r.signal}; ${locked}`;
  }
  if (r.exitCode === 0) return "";
  const lines = r.stderr.trim().split("\n");
  const shown = lines.length > SCRUB_REPORT_LINES
    ? [...lines.slice(0, SCRUB_REPORT_LINES), `... ${lines.length - SCRUB_REPORT_LINES} more; \`scrub ${runs}\` lists them all`]
    : lines;
  return `${TAG} scrub of ${runs} incomplete (exit ${r.exitCode}):\n${shown.join("\n")}`;
}

/** Redacts CAMPAIGN's harness.out and harness.err in place, once the unit that appends
 * to them has stopped. A log that cannot be scanned is withheld. Returns an error report. */
async function redactLogs(h: Host, campaign: string): Promise<string> {
  const errors: string[] = [];
  for (const name of LOGS) {
    const path = join(campaign, name);
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
    } catch (e) {
      if (errno(e) !== "ENOENT") errors.push(`${path}: not scanned: ${errno(e)}`);
      continue;
    }
    try {
      const size = fstatSync(fd).size;
      let text: string | undefined;
      let clean: string;
      try {
        if (size > LOG_SCAN_BYTES) throw new ScanError(`${size} bytes is past the scan limit`);
        const buf = Buffer.alloc(size);
        text = buf.subarray(0, readSync(fd, buf, 0, size, 0)).toString("utf8");
        clean = await secretRedact(h, text);
      } catch (e) {
        if (!(e instanceof ScanError)) throw e;
        clean = `${TAG} withheld: not scanned for secrets: ${e.message}\n`;
        errors.push(`${path}: withheld, not scanned: ${e.message}`);
      }
      if (clean !== text) {
        ftruncateSync(fd, 0);
        writeSync(fd, clean, 0);
      }
    } catch (e) {
      errors.push(`${path}: could not redact: ${errno(e)}`);
    } finally {
      closeSync(fd);
    }
  }
  return errors.length ? `${TAG} logs of ${basename(campaign)}:\n${errors.join("\n")}` : "";
}

/** Creates CAMPAIGN/NAME. A missing mark only means the next sweep looks again. */
function mark(campaign: string, name: string): string {
  try {
    closeSync(openSync(join(campaign, name), constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600));
    return "";
  } catch (e) {
    return `${TAG} could not mark ${basename(campaign)} ${name}; the next sweep retries: ${errno(e)}`;
  }
}

const joined = (...parts: string[]): string => parts.filter(Boolean).join("\n");

/** Scrubs CAMPAIGN, whose unit systemd has said is stopped, and marks it when clean. Left
 * dirty, every sweep scrubs it again, but only its first report is given in full. */
async function scrubStopped(h: Host, campaign: string): Promise<string> {
  const report = joined(await scrubRuns(h, join(campaign, "out/runs")), await redactLogs(h, campaign));
  if (!report) return mark(campaign, SCRUBBED_MARK);
  if (lexists(join(campaign, REPORTED_MARK))) {
    return `${TAG} ${campaign}/out/runs still incomplete, as reported before; \`scrub\` it after fixing what blocks it`;
  }
  return joined(report, mark(campaign, REPORTED_MARK));
}

const STOPPED = ["inactive", "failed"];

/** The scrub after a campaign's own unit. Asks systemd first: a unit that outlived the
 * broker's wait can still write, so such a campaign is scrubbed best-effort and left
 * unmarked for the sweep. */
export async function scrubAfterUnit(h: Host, campaign: string): Promise<string> {
  let why: string;
  try {
    const state = await unitState(h, UNIT_PREFIX + basename(campaign));
    if (STOPPED.includes(state)) return await scrubStopped(h, campaign);
    why = `unit for ${basename(campaign)} still ${state || "unknown"}`;
  } catch (e) {
    why = `cannot ask systemd about ${basename(campaign)}: ${(e as Error).message}`;
  }
  return joined(await scrubRuns(h, join(campaign, "out/runs")), `${TAG} ${why}; left for the sweep`);
}

/** Scrubs, once, every campaign but SKIP whose unit ran and has stopped: a broker that
 * exits mid-campaign takes its unit down (pdeathsig) before its own scrub runs.
 * A campaign with no runs/ yet is still in setup. */
export async function scrubSettled(h: Host, campaigns: string, skip: string): Promise<string> {
  const reports: string[] = [];
  for (const entry of readdirSync(campaigns, { withFileTypes: true })) {
    const campaign = join(campaigns, entry.name);
    if (campaign === skip || !entry.isDirectory() || lexists(join(campaign, SCRUBBED_MARK)) || !lexists(join(campaign, "out/runs"))) continue;
    let state: string;
    try {
      state = await unitState(h, UNIT_PREFIX + entry.name);
    } catch (e) {
      reports.push(`${TAG} sweep stopped: cannot ask systemd about ${entry.name}: ${(e as Error).message}`);
      break;
    }
    if (STOPPED.includes(state)) reports.push(await scrubStopped(h, campaign));
  }
  return joined(...reports);
}

/** The scrub reports that lead a response, capped at SCRUB_REPORT_CHARS. */
export function scrubSection(...reports: string[]): string {
  const section = joined(...reports);
  return section.length > SCRUB_REPORT_CHARS ? `${section.slice(0, SCRUB_REPORT_CHARS)}\n${TAG} scrub reports cut` : section;
}

/** Gives every directory under ROOT its owner bits back, top down, so it can be removed:
 * a run can leave a mode-000 directory no scrub could enter. Links are never followed. */
function unlockTree(root: string): void {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries.filter((d) => d.isDirectory())) {
    try {
      setDirMode(join(root, e.name), 0o700);
    } catch {
      continue;
    }
    unlockTree(join(root, e.name));
  }
}

/** Removes campaigns untouched for a week. */
export function prune(campaigns: string): void {
  for (const e of readdirSync(campaigns, { withFileTypes: true })) {
    const path = join(campaigns, e.name);
    if (!e.isDirectory() || Date.now() - lstatSync(path).mtimeMs < RETAIN_MS) continue;
    unlockTree(path);
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      // what cannot go now goes at a later prune
    }
  }
}
