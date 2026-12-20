// Fixed state paths under ~/.local/state. They ignore XDG_* on purpose: a
// variable the session can set must not move where records are read from.
import { homedir } from "node:os";
import { join } from "node:path";

export interface StatePaths {
  readonly root: string;
  readonly diffs: string;
  readonly artl: string;
  readonly published: string;
  readonly flushLog: string;
  readonly smokeRuns: string;
}

export function statePaths(home: string = homedir()): StatePaths {
  const root = join(home, ".local", "state", "commit-status");
  return {
    root,
    diffs: join(root, "diffs"),
    artl: join(root, "artl.jsonl"),
    published: join(root, "published.json"),
    flushLog: join(root, "flush.log"),
    smokeRuns: join(home, ".local", "state", "feature-vm", "runs.jsonl"),
  };
}
