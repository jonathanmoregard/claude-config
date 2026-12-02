// StopFailure (matcher authentication_failed) and UserPromptSubmit.
// StopFailure output is ignored by Claude Code, so the stalled session is told
// on its next prompt instead. Never reads credentials. Always exits 0.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const STATE = join(homedir(), ".local", "state", "claude-login-expiry");
const STAMP = join(STATE, "last-failure");
const SESSIONS = join(STATE, "sessions");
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
  mkdirSync(SESSIONS, { recursive: true, mode: 0o700 });
  appendFailure(session, {
    at: new Date(now).toISOString(),
    agent: typeof payload.agent_type === "string" ? `subagent ${payload.agent_type}` : "main",
  });
  const newOutage = lastFailureMs() < now - OUTAGE_GAP_MS;
  touch(STAMP, now);
  if (newOutage) toast(typeof payload.cwd === "string" ? payload.cwd : "?");
  pruneMarkers(now);
}

function tellSession(session: string): void {
  const marker = join(SESSIONS, `${session}.json`);
  const failures = readFailures(marker);
  if (failures.length === 0) return;
  rmSync(marker, { force: true });
  const list = failures.map((f) => `${f.at} (${f.agent})`).join(", ");
  const additionalContext = `Claude login expired: turns in this session stopped with `
    + `authentication_failed at ${list}. Turns between the first of those and this prompt did not `
    + `run, including replies to background-task notifications that arrived meanwhile, and a `
    + `subagent that stopped then may have left its work half done.`;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext },
  }));
}

function readFailures(marker: string): Failure[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(marker, "utf8"));
    return Array.isArray(parsed) ? parsed.filter(isFailure) : [];
  } catch {
    return [];
  }
}

function isFailure(value: unknown): value is Failure {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.at === "string" && typeof record.agent === "string";
}

function appendFailure(session: string, failure: Failure): void {
  const marker = join(SESSIONS, `${session}.json`);
  const tmp = `${marker}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify([...readFailures(marker), failure]), { mode: 0o600 });
  renameSync(tmp, marker);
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

function toast(cwd: string): void {
  try {
    execFileSync("notify-send", ["--urgency=critical", "--app-name=claude-login",
      "Claude login expired",
      `Claude sessions and their background agents are stopped (first: ${cwd}). `
        + "Run /login in any Claude session, then send each stalled session a prompt."],
    { stdio: "ignore", timeout: 5000 });
  } catch {
    // No notification daemon (headless, CI): the session marker still carries it.
  }
}

function pruneMarkers(now: number): void {
  for (const name of readdirSync(SESSIONS)) {
    const path = join(SESSIONS, name);
    try {
      if (statSync(path).mtimeMs < now - MARKER_TTL_MS) rmSync(path, { force: true });
    } catch {
      // Raced with another session's prune.
    }
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`login-expiry: ${String(error)}\n`);
}
