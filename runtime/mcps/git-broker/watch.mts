// Host-side GitHub watches: a wait-for process per (repo, kind, number), its
// result published to the status file runtime/scripts/wait-for reads.
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

import { redact } from "../lib/redact.mts";
import { start } from "../lib/run.mts";
import { renderWatchStatus, type WatchStatus } from "../lib/watch-status.mts";
import { refuse } from "./policy.mts";

const MAX_LIVE = 16;
const STOPPED = "wait-for: host watch stopped because the git broker exited; start a new watch";

type Watching = Extract<WatchStatus, { state: "watching" }>;

export function statusPath(root: string, repo: string, kind: string, number: number): string {
  return join(root, repo, `${kind}-${number}.json`);
}

/** Creates the private directories down to `dir`, refusing symlinks and other owners on the way. */
export function ensureStatusDir(root: string, dir: string): void {
  const fail = (why: string): never => refuse("watch-dir", `watch status directory ${why}`);
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
  } catch (e) {
    fail(`could not be created: ${(e as Error).message}`);
  }
  const parts = relative(root, dir).split("/").filter(Boolean);
  const chain = [root, ...parts.map((_, i) => join(root, ...parts.slice(0, i + 1)))];
  for (const component of chain) {
    try {
      mkdirSync(component, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") fail(`could not be created: ${(e as Error).message}`);
    }
    const st = lstatSync(component);
    if (st.isSymbolicLink()) fail(`component is a symlink: ${component}`);
    if (!st.isDirectory()) fail(`component is not a directory: ${component}`);
    if (st.uid !== process.getuid?.()) fail(`is not owned by uid ${process.getuid?.()}`);
  }
  if (realpathSync(dir) !== join(realpathSync(root), ...parts)) fail("traverses a symlink");
}

function writeAtomic(file: string, body: string): void {
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
}

// The status file is a symlink to one file per watch. A start repoints it;
// a finish writes only its own file and keeps it only while still pointed
// at. So a watch replaced by a later start, in this broker or another one,
// can never overwrite the newer watch's status, and no lock is needed.
const ownFile = (path: string, watchId: string): string => join(dirname(path), `.${basename(path)}.${watchId}`);

function claim(path: string, status: Watching): void {
  const own = ownFile(path, status.watch_id);
  writeAtomic(own, renderWatchStatus(status));
  let previous: string | undefined;
  try {
    previous = readlinkSync(path);
  } catch {
    // no earlier watch, or a regular file another broker wrote
  }
  const link = `${own}.link`;
  symlinkSync(basename(own), link);
  renameSync(link, path);
  if (previous && previous !== basename(own) && /^\.[^/]*\.[0-9a-f]{32}$/.test(previous)) {
    try {
      unlinkSync(join(dirname(path), previous));
    } catch {
      // its watch already cleaned up
    }
  }
}

function publish(path: string, status: WatchStatus): void {
  const own = ownFile(path, status.watch_id);
  writeAtomic(own, renderWatchStatus(status));
  let current: string | undefined;
  try {
    current = readlinkSync(path);
  } catch {
    // replaced by another broker's regular file
  }
  if (current !== basename(own)) rmSync(own, { force: true });
}

function finished(watching: Watching, exit: number | undefined, line: string): WatchStatus {
  // wait-for accepts only exits 0-255; a watcher killed by a signal has none.
  const code = exit !== undefined && exit >= 0 && exit <= 255 ? exit : 1;
  return { ...watching, state: "done", exit: code, line, finished_at: Math.floor(Date.now() / 1000) };
}

const lastLine = (out: string): string => redact(out.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? "").slice(0, 500);

interface Live {
  stop(): void;
  path: string;
  watching: Watching;
}

export class Watches {
  readonly #live = new Map<string, Live>();

  /** Starts `argv` as the watch for `key`, replacing (and stopping) any earlier one. */
  start(key: string, argv: readonly string[], env: Record<string, string>, path: string, watching: Watching): void {
    const old = this.#live.get(key);
    if (!old && this.#live.size >= MAX_LIVE) refuse("watch-limit", `git-broker allows at most ${MAX_LIVE} live GitHub watches`);
    old?.stop();
    claim(path, watching);
    const [file, ...args] = argv;
    // Its own process group, so a stop also reaches the gh that wait-for runs.
    const child = start(file!, args, { env, cwd: "/", all: true, detached: true });
    const stop = (): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // already gone
      }
    };
    const entry: Live = { stop, path, watching };
    this.#live.set(key, entry);
    const done = (exit: number | undefined, out: string): void => {
      if (this.#live.get(key) !== entry) return;
      this.#live.delete(key);
      try {
        publish(path, finished(watching, exit, lastLine(out)));
      } catch {
        // The status directory is gone or full: wait-for sees the file stay
        // "watching" until its own timeout. Nothing here may take the broker down.
      }
    };
    void child.result.then((r) => done(r.exitCode, r.all ?? ""), () => done(undefined, ""));
  }

  /** Stops every live watch and marks it stopped, unless a newer watch owns its file. */
  shutdown(): void {
    const live = [...this.#live.values()];
    this.#live.clear();
    for (const { stop, path, watching } of live) {
      stop();
      try {
        publish(path, finished(watching, 1, STOPPED));
      } catch {
        // as in `done`: one unwritable status must not keep the others from being marked
      }
    }
  }
}
