// PreCompact and PostCompact. Claude Code's own compaction carries the handoff:
// PreCompact prints the handoff template, which Claude Code adds to the summary
// instructions; PostCompact files the summary where idle-handoff.sh finds this
// session's handoff (reflect.sh --mission-path):
//   ~/.local/state/claude-self-compact/<sid>/handoff/mission.md
//   ~/.local/state/claude-self-compact/<sid>/cwd   (the project it belongs to)
// Never blocks a compaction: every path exits 0.

import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// The session-id charset reflect.sh's resolver accepts (is_valid_sid).
const SESSION_ID = /^(?!\.)[A-Za-z0-9._-]{1,128}$/;
const RETENTION_MS = 30 * 86_400_000;

// Bare heading lines: idle-handoff.sh reads `## Next` only as a whole line.
const INSTRUCTIONS = `Write this summary as the handoff for whoever continues this session with nothing else in context, concrete enough to continue from this summary alone. Use exactly these five markdown headings, each alone on its line:

## Done
What is finished, and the facts that were established.

## Next
The specific next actions, most important first.

## Blocked
Anything stuck, and on what.

## Open questions
What is genuinely undecided, including questions put to the user that are still unanswered.

## State on disk
Branch, commits with SHAs, files touched, what is verified, which PR waits on whom.

Under a heading with nothing to report, write exactly \`(none)\`.

Keep durable facts verbatim: paths, IDs, URLs, SHAs, and every decision or standing directive the user stated.
`;

interface Payload {
  readonly hook_event_name?: unknown;
  readonly session_id?: unknown;
  readonly cwd?: unknown;
  readonly compact_summary?: unknown;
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
  switch (payload.hook_event_name) {
    case "PreCompact":
      process.stdout.write(INSTRUCTIONS);
      return;
    case "PostCompact":
      writeHandoff(payload);
      return;
  }
}

function writeHandoff(payload: Payload): void {
  // reflect.sh's recursion break and its pipeline-session marker (truthy set of
  // lib.sh reflect_truthy): a reflection worker resumes the parent at the
  // compaction threshold, and neither its summary nor a pipeline session's may
  // become the project's newest handoff.
  for (const flag of ["REFLECT_SUBPROCESS", "CLAUDE_PIPELINE_INTERNAL"]) {
    if (/^(1|true|yes|on)$/i.test((process.env[flag] ?? "").trim())) return;
  }
  // Interactive sessions only, as every `${CLAUDE_CODE_ENTRYPOINT:-cli}` hook gate:
  // idle-handoff.sh forks on the project's newest handoff from any session.
  if ((process.env["CLAUDE_CODE_ENTRYPOINT"] ?? "cli") !== "cli") return;
  const session = payload.session_id;
  const summary = payload.compact_summary;
  if (typeof session !== "string" || !SESSION_ID.test(session)) return;
  if (typeof summary !== "string" || summary.trim() === "") return;
  const cwd = typeof payload.cwd === "string" && payload.cwd !== "" ? payload.cwd : process.cwd();
  process.umask(0o077);
  // Same root as session-reflect's lib.sh (CLAUDE_SESSIONS_DIR overrides it for tests).
  const root = process.env["CLAUDE_SESSIONS_DIR"] || join(homedir(), ".local", "state", "claude-self-compact");
  const sessionDir = join(root, session);
  const handoffDir = join(sessionDir, "handoff");
  mkdirSync(handoffDir, { recursive: true, mode: 0o700 });
  const stamp = `<!-- compact-handoff sid=${session} ts=${new Date().toISOString()} -->\n`;
  atomicWrite(join(handoffDir, "mission.md"), stamp + summary.replace(/\n*$/, "\n"));
  // After the handoff, so a resolvable sidecar always has a handoff beside it.
  atomicWrite(join(sessionDir, "cwd"), `${projectRoot(cwd)}\n`);
  pruneSessions(root, Date.now() - RETENTION_MS);
}

// Session dirs whose newest entry is older than the cutoff; loose files stay.
function pruneSessions(root: string, cutoff: number): void {
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    try {
      if (SESSION_ID.test(name) && lstatSync(dir).isDirectory() && newestMtime(dir) < cutoff) {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // One unreadable dir does not stop the rest.
    }
  }
}

function newestMtime(path: string): number {
  const st = lstatSync(path);
  let newest = st.mtimeMs;
  if (st.isDirectory()) {
    for (const name of readdirSync(path)) newest = Math.max(newest, newestMtime(join(path, name)));
  }
  return newest;
}

// Same rule as session-reflect's mission_project_root: the git toplevel, else the dir.
function projectRoot(dir: string): string {
  try {
    const top = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
    }).trim();
    return top === "" ? dir : top;
  } catch {
    return dir;
  }
}

function atomicWrite(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`compact-handoff: ${String(error)}\n`);
}
process.exitCode = 0;
