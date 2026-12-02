// StopFailure (matcher authentication_failed) and UserPromptSubmit.
// StopFailure output is ignored by Claude Code, so the stalled session is told
// on its next prompt instead. Never reads credentials. Always exits 0.

import { execFileSync } from "node:child_process";
import {
  mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, utimesSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const STATE = join(homedir(), ".local", "state", "claude-login-expiry");
const STAMP = join(STATE, "last-failure");
const SESSIONS = join(STATE, "sessions");
const LOCK = join(STATE, "toast.lock");
const BREAK_LOCK = join(STATE, "toast.lock.break");
const LOCK_WAIT_MS = 2000;
const LOCK_STALE_MS = 30_000;
const OUTAGE_GAP_MS = 30 * 60_000;
const MARKER_TTL_MS = 7 * 86_400_000;
const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;

interface Payload {
  readonly hook_event_name?: unknown;
  readonly session_id?: unknown;
  readonly error?: unknown;
  readonly cwd?: unknown;
  readonly agent_type?: unknown;
}

interface Failure {
  readonly at: string;
  readonly agent: string;
}

function main(): void {
  let payload: Payload;
  try {
    const parsed: unknown = JSON.parse(readFileSync(0, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    payload = parsed;
  } catch {
    return;
  }
  const session = typeof payload.session_id === "string" && SESSION_ID.test(payload.session_id)
    ? payload.session_id : undefined;
  if (session === undefined) return;
  switch (payload.hook_event_name) {
    case "StopFailure":
      if (payload.error === "authentication_failed") recordFailure(session, payload);
      return;
    case "UserPromptSubmit":
      tellSession(session);
      return;
  }
}

function recordFailure(session: string, payload: Payload): void {
  const now = Date.now();
  const dir = join(SESSIONS, session);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const failure: Failure = {
    at: new Date(now).toISOString(),
    agent: typeof payload.agent_type === "string" ? `subagent ${payload.agent_type}` : "main",
  };
  // Maildir delivery: a reader sees a whole record or none, and never races a writer.
  const name = join(dir, `${now}-${process.pid}`);
  writeFileSync(`${name}.tmp`, JSON.stringify(failure), { mode: 0o600 });
  renameSync(`${name}.tmp`, `${name}.json`);
  withLock(() => {
    const newOutage = lastFailureMs() < now - OUTAGE_GAP_MS;
    if (!newOutage || toast(typeof payload.cwd === "string" ? payload.cwd : "?")) touch(STAMP, now);
  });
  pruneMarkers(now);
}

// Gives up after a short wait instead of stalling: the failure is already
// recorded, and the holder is deciding the same toast.
function withLock(body: () => void): void {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(LOCK);
      break;
    } catch {
      breakStaleLock();
      if (Date.now() > deadline) return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    body();
  } finally {
    rmSync(LOCK, { recursive: true, force: true });
  }
}

// Broken only under a second lock, as Mercurial's lock.py does: two waiters
// that both saw the dead holder's lock would otherwise each remove one, the
// later removing the lock the earlier had just taken.
function breakStaleLock(): void {
  try {
    mkdirSync(BREAK_LOCK);
  } catch {
    if (isStale(BREAK_LOCK)) rmSync(BREAK_LOCK, { recursive: true, force: true });
    return;
  }
  try {
    if (isStale(LOCK)) rmSync(LOCK, { recursive: true, force: true });
  } finally {
    rmSync(BREAK_LOCK, { recursive: true, force: true });
  }
}

function isStale(lock: string): boolean {
  try {
    return statSync(lock).mtimeMs < Date.now() - LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function tellSession(session: string): void {
  const failures = claimFailures(join(SESSIONS, session));
  if (failures.length === 0) return;
  const list = failures.map((f) => `${f.at} (${f.agent})`).join(", ");
  const additionalContext = `Claude login expired: turns in this session stopped with `
    + `authentication_failed at ${list}. Turns between the first of those and this prompt did not `
    + `run, including replies to background-task notifications that arrived meanwhile, and a `
    + `subagent that stopped then may have left its work half done.`;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext },
  }));
}

function claimFailures(dir: string): Failure[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const failures = names.flatMap((n) => {
    const claimed = join(dir, `${n}.${process.pid}.told`);
    try {
      renameSync(join(dir, n), claimed);
    } catch {
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(claimed, "utf8"));
      return isFailure(parsed) ? [parsed] : [];
    } catch {
      return [];
    } finally {
      rmSync(claimed, { force: true });
    }
  });
  return failures.sort((a, b) => a.at.localeCompare(b.at));
}

function isFailure(value: unknown): value is Failure {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.at === "string" && typeof record.agent === "string";
}

function lastFailureMs(): number {
  try {
    return statSync(STAMP).mtimeMs;
  } catch {
    return 0;
  }
}

function touch(path: string, ms: number): void {
  writeFileSync(path, "", { mode: 0o600 });
  utimesSync(path, ms / 1000, ms / 1000);
}

function toast(cwd: string): boolean {
  try {
    execFileSync("notify-send", ["--urgency=critical", "--app-name=claude-login",
      "Claude login expired",
      `Claude sessions and their background agents are stopped (first: ${cwd}). `
        + "Run /login in any Claude session, then send each stalled session a prompt."],
    { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    // No notification daemon (headless, CI): the session marker still carries it.
    return false;
  }
}

function pruneMarkers(now: number): void {
  for (const session of readdirSync(SESSIONS)) {
    const dir = join(SESSIONS, session);
    try {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).mtimeMs < now - MARKER_TTL_MS) rmSync(path, { force: true });
      }
      if (statSync(dir).mtimeMs < now - MARKER_TTL_MS) rmdirSync(dir);
    } catch {
      // Raced with another session's prune, or the directory is still in use.
    }
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`login-expiry: ${String(error)}\n`);
}
