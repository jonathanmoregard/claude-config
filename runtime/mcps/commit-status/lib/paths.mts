// Fixed state paths under ~/.local/state. They ignore XDG_* on purpose: a
// variable the session can set must not move where records are read from.
import { homedir } from "node:os";
import { join } from "node:path";

export interface StatePaths {
  readonly root: string;
  readonly diffs: string;
  /** open_smoke exports each commit to smoke/<nonce>/tree. */
  readonly smoke: string;
  readonly artl: string;
  readonly published: string;
  readonly flushLog: string;
}

export function statePaths(home: string = homedir()): StatePaths {
  const root = join(home, ".local", "state", "commit-status");
  return {
    root,
    diffs: join(root, "diffs"),
    smoke: join(root, "smoke"),
    artl: join(root, "artl.jsonl"),
    published: join(root, "published.json"),
    flushLog: join(root, "flush.log"),
  };
}
