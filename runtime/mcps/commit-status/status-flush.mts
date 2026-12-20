// Stop and PostToolUse(mcp__git_broker__git) hook, run detached
// (`setsid -f ... >/dev/null 2>&1`): posts the artl/claude-advisor and
// smoke/feature-vm commit statuses the records call for.
//
// The publisher token is the file at $COMMIT_STATUS_TOKEN_FILE (default
// /run/agenix/github-commit-status-token), a credential only this hook reads.
// Without it everything is computed, nothing is posted, and flush.log says how
// many statuses are owed. The payload is not read: every flush recomputes all
// statuses from the records. Always exits 0 with no output.
import { Octokit } from "@octokit/rest";
import { readFileSync } from "node:fs";

import { statePaths } from "./lib/paths.mts";
import { flush, type StatusClient } from "./lib/publish.mts";

export const DEFAULT_TOKEN_FILE = "/run/agenix/github-commit-status-token";

export function publisher(tokenFile: string): StatusClient | null {
  let token: string;
  try {
    token = readFileSync(tokenFile, "utf8").trim();
  } catch {
    return null;
  }
  return token === "" ? null : new Octokit({ auth: token, userAgent: "claude-status-flush" });
}

if (import.meta.main) {
  try {
    await flush({
      paths: statePaths(), now: new Date(),
      client: publisher(process.env["COMMIT_STATUS_TOKEN_FILE"] || DEFAULT_TOKEN_FILE),
    });
  } catch (err) {
    process.stderr.write(`status-flush: ${String(err)}\n`);
  }
}
