// Stop and PostToolUse(mcp__git_broker__git) hook, run detached
// (`setsid -f ... >/dev/null 2>&1`): posts the artl/claude-advisor and
// smoke/feature-vm commit statuses the records call for.
//
// The publisher token is the file at $COMMIT_STATUS_TOKEN_FILE (default
// /run/agenix/github-commit-status-token), a credential only this hook reads.
// Without it everything is computed, nothing is posted, and flush.log says how
// many statuses are owed. Only a missing file means no token: any other read
// error (EACCES, EISDIR) gets its own flush.log line, path and error code. The payload is not read: every flush recomputes all
// statuses from the records. Always exits 0 with no output.
import { Octokit } from "@octokit/rest";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";

import { statePaths, type StatePaths } from "./lib/paths.mts";
import { flush, type StatusClient } from "./lib/publish.mts";

export const DEFAULT_TOKEN_FILE = "/run/agenix/github-commit-status-token";

export function publisher(tokenFile: string, paths: StatePaths, now: Date): StatusClient | null {
  let token: string;
  try {
    token = readFileSync(tokenFile, "utf8").trim();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "unknown error";
    if (code !== "ENOENT") {
      mkdirSync(paths.root, { recursive: true, mode: 0o700 });
      appendFileSync(paths.flushLog, `${now.toISOString()} cannot read publisher token ${tokenFile}: ${code}\n`);
    }
    return null;
  }
  return token === "" ? null : new Octokit({ auth: token, userAgent: "claude-status-flush" });
}

if (import.meta.main) {
  try {
    const paths = statePaths();
    const now = new Date();
    await flush({ paths, now, client: publisher(process.env["COMMIT_STATUS_TOKEN_FILE"] || DEFAULT_TOKEN_FILE, paths, now) });
  } catch (err) {
    process.stderr.write(`status-flush: ${String(err)}\n`);
  }
}
