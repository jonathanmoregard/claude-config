// Host-side wait-for watchers and the status files an agent without GitHub
// auth waits on. Every broker process writes a status file under the same
// flock(2) lock, so the newest watch start always owns the file.
import { type ChildProcess, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync,
  renameSync, statSync, unlinkSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";

import { BrokerError } from "./policy.mts";
import { type Env, returnCode, spawnStarted, terminateProcessGroup } from "./process.mts";
import { redactSecrets } from "./redact.mts";
import {
  decodeLenient, isAbs, isParentOf, parentOf, pathParts, pjoin, pyErrText, pyExcName, pyHead, pyJsonDumps, pyStrip,
  splitlines, which,
} from "./py.mts";

export const MAX_LIVE_WATCHES = 16;
export const STOPPED_LINE = "wait-for: host watch stopped because the git broker exited; start a new watch";

export type WatchStatus = Record<string, string | number>;

/** A pathlib join: "." and empty components vanish, ".." stays. */
function plJoin(root: string, ...parts: string[]): string {
  const kept = parts.flatMap((p) => pathParts(p));
  return kept.length === 0 ? root : `${root === "/" ? "" : root}/${kept.join("/")}`;
}

const within = (root: string, path: string): boolean => root === path || isParentOf(root, path);

export function watchStatusPath(root: string, repo: string, kind: string, num: number): string {
  const cut = repo.indexOf("/");
  const path = plJoin(root, repo.slice(0, cut), repo.slice(cut + 1), `${kind}-${num}.json`);
  if (!isAbs(root) || !within(root, path)) throw new BrokerError("watch status path escapes watchStatusDir");
  return path;
}

function isDirFollowing(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** Path.mkdir(mode, exist_ok=True[, parents=True]): only the leaf gets `mode`. */
function mkdirExistOk(path: string, mode: number, makeParents: boolean): void {
  try {
    mkdirSync(path, { mode });
  } catch (exc) {
    const code = (exc as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && makeParents && parentOf(path) !== path) {
      mkdirExistOk(parentOf(path), 0o777, true);
      mkdirExistOk(path, mode, false);
      return;
    }
    if (code === "EEXIST" && isDirFollowing(path)) return;
    throw exc;
  }
}

/** Create private watch directories and refuse symlinks or foreign owners. */
export function ensureOwnedWatchDirectory(root: string, directory: string): void {
  if (!isAbs(root) || !within(root, directory)) throw new BrokerError("watch status directory escapes watchStatusDir");
  try {
    mkdirExistOk(root, 0o700, true);
  } catch (exc) {
    throw new BrokerError(`could not create watchStatusDir: ${pyErrText(exc)}`);
  }
  const relative = directory === root ? [] : pathParts(directory.slice(root === "/" ? 1 : root.length + 1));
  const components = [root];
  let current = root;
  for (const part of relative) {
    current = plJoin(current, part);
    try {
      mkdirExistOk(current, 0o700, false);
    } catch (exc) {
      throw new BrokerError(`could not create watch status directory: ${pyErrText(exc)}`);
    }
    components.push(current);
  }
  const uid = process.getuid?.() ?? 0;
  for (const component of components) {
    let info;
    try {
      info = lstatSync(component);
    } catch (exc) {
      throw new BrokerError(`could not verify watch status directory: ${pyErrText(exc)}`);
    }
    if (info.isSymbolicLink()) throw new BrokerError(`watch status directory component is a symlink: ${component}`);
    if (!info.isDirectory()) throw new BrokerError(`watch status component is not a directory: ${component}`);
    if (info.uid !== uid) throw new BrokerError(`watch status directory is not owned by uid ${uid}`);
  }
  if (realpathSync(directory) !== plJoin(realpathSync(root), ...relative)) {
    throw new BrokerError("watch status directory traverses a symlink");
  }
}

/**
 * Hold the flock(2) lock every broker process takes before writing `path`.
 * Node has no flock binding, so util-linux flock(1) takes it on an inherited
 * descriptor: the lock belongs to the open file description and stays held
 * through our descriptor until it is closed. The section runs synchronously,
 * so no other holder in this process can be waiting on the event loop.
 */
function withWatchLock<T>(root: string, path: string, section: () => T): T {
  ensureOwnedWatchDirectory(root, parentOf(path));
  const lockPath = pjoin(parentOf(path), `.${path.slice(parentOf(path).length + 1)}.lock`);
  let fd: number;
  try {
    fd = openSync(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  } catch (exc) {
    throw new BrokerError(pyErrText(exc, lockPath));
  }
  try {
    const flock = which("flock");
    if (flock === null) throw new BrokerError("could not lock watch status file: flock not found on PATH");
    const locked = spawnSync(flock, ["--exclusive", "3"], { stdio: ["ignore", "ignore", "pipe", fd] });
    if (locked.error !== undefined || locked.status !== 0) {
      throw new BrokerError(`could not lock watch status file: ${pyStrip(String(locked.stderr ?? locked.error ?? ""))}`);
    }
    return section();
  } finally {
    closeSync(fd);
  }
}

function replaceWatchStatus(path: string, data: WatchStatus): void {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789_";
  let temp: string | null = null;
  let fd: number | null = null;
  try {
    for (let attempt = 0; fd === null; attempt++) {
      const name = [...randomBytes(8)].map((b) => alphabet[b % alphabet.length]).join("");
      const candidate = pjoin(parentOf(path), `.watch-${name}.json`);
      try {
        fd = openSync(candidate, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        temp = candidate;
      } catch (exc) {
        if ((exc as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 100) throw exc;
      }
    }
    fchmodSync(fd, 0o600);
    writeSync(fd, `${pyJsonDumps(data, { compact: true, sortKeys: true })}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(temp ?? "", path);
    temp = null;
  } finally {
    if (fd !== null) closeSync(fd);
    if (temp !== null) {
      try { unlinkSync(temp); } catch { /* already gone */ }
    }
  }
}

export function claimWatchStatus(root: string, path: string, watching: WatchStatus): void {
  withWatchLock(root, path, () => replaceWatchStatus(path, watching));
}

/** Publish only while the file still names this watch: a watch replaced by a later start never regresses the file. */
export function publishWatchResult(root: string, path: string, result: WatchStatus): void {
  withWatchLock(root, path, () => {
    let current: unknown;
    try {
      current = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path)));
    } catch {
      return;
    }
    if (typeof current === "object" && current !== null && !Array.isArray(current)
      && (current as Record<string, unknown>)["watch_id"] === result["watch_id"]) {
      replaceWatchStatus(path, result);
    }
  });
}

export function finishedWatchStatus(watching: WatchStatus, rc: number | null, line: string, now: () => number): WatchStatus {
  return { ...watching, state: "done", exit: rc ?? 1, line, finished_at: Math.floor(now() / 1000) };
}

/** The last nonempty output line, redacted and bounded. */
export function watchResultLine(output: string): string {
  let line = "";
  for (const candidate of splitlines(output)) {
    if (pyStrip(candidate)) line = pyStrip(candidate);
  }
  return pyHead(redactSecrets(line), 500);
}

interface WatchRecord {
  child: ChildProcess;
  exited: Promise<void>;
  root: string;
  path: string;
  watching: WatchStatus;
}

export type WatchKey = readonly [repo: string, kind: string, num: number];

/** A promise chain standing in for the registry's lock. */
class Mutex {
  #tail: Promise<void> = Promise.resolve();

  async run<T>(section: () => Promise<T> | T): Promise<T> {
    const previous = this.#tail;
    let release = (): void => {};
    this.#tail = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      return await section();
    } finally {
      release();
    }
  }
}

/**
 * The watcher's merged stdout and stderr go to one unlinked private file, so
 * the last line keeps the order the watcher wrote it in.
 */
function openOutputCapture(): number {
  const path = pjoin(tmpdir(), `.git-broker-watch-${randomUUID()}`);
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  unlinkSync(path);
  return fd;
}

function readCapture(fd: number): string {
  const chunks: Buffer[] = [];
  const buf = Buffer.alloc(65536);
  for (let pos = 0; ;) {
    const n = readSync(fd, buf, 0, buf.length, pos);
    if (n <= 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
    pos += n;
  }
  return decodeLenient(Buffer.concat(chunks)).replace(/\r\n?/g, "\n");
}

/** Owns live host watchers and serializes replacement and shutdown. */
export class WatchRegistry {
  readonly #lock = new Mutex();
  readonly #entries = new Map<string, WatchRecord>();
  readonly #pending = new Set<Promise<void>>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  get size(): number {
    return this.#entries.size;
  }

  async start(key: WatchKey, argv: readonly string[], env: Env, root: string, path: string, watching: WatchStatus): Promise<void> {
    const id = JSON.stringify(key);
    const record = await this.#lock.run(async () => {
      const old = this.#entries.get(id);
      if (old === undefined && this.#entries.size >= MAX_LIVE_WATCHES) {
        throw new BrokerError(`git-broker allows at most ${MAX_LIVE_WATCHES} live GitHub watches`);
      }
      if (old !== undefined) {
        await terminateProcessGroup(old.child, old.exited);
        this.#entries.delete(id);
      }
      claimWatchStatus(root, path, watching);
      let outFd: number | null = null;
      let child: ChildProcess;
      try {
        outFd = openOutputCapture();
        child = await spawnStarted(argv, { env, cwd: "/", detached: true, stdio: ["ignore", outFd, outFd] });
      } catch (exc) {
        if (outFd !== null) closeSync(outFd);
        publishWatchResult(root, path, finishedWatchStatus(watching, 1, `wait-for: could not start host watch: ${pyExcName(exc)}`, this.#now));
        throw new BrokerError("could not start host wait-for watcher", { cause: exc });
      }
      const fd = outFd;
      const exited = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once("exit", () => resolve());
      });
      const entry: WatchRecord = { child, exited, root, path, watching: { ...watching } };
      this.#entries.set(id, entry);
      return { entry, fd };
    });
    const done = this.#finish(id, record.entry, record.fd);
    this.#pending.add(done);
    void done.finally(() => this.#pending.delete(done));
  }

  async #finish(id: string, record: WatchRecord, fd: number): Promise<void> {
    await record.exited;
    let line: string;
    try {
      line = watchResultLine(readCapture(fd));
    } finally {
      closeSync(fd);
    }
    await this.#lock.run(() => {
      if (this.#entries.get(id) !== record) return;
      try {
        publishWatchResult(record.root, record.path, finishedWatchStatus(record.watching, returnCode(record.child), line, this.#now));
      } catch (exc) {
        process.stderr.write(`[git-broker] could not publish watch result: ${pyErrText(exc)}\n`);
      }
      this.#entries.delete(id);
    });
  }

  /** Resolves once every exited watcher's result is published; for tests. */
  async settled(): Promise<void> {
    while (this.#pending.size > 0) await Promise.all([...this.#pending]);
  }

  async shutdown(): Promise<void> {
    const records = await this.#lock.run(() => {
      const all = [...this.#entries.values()];
      this.#entries.clear();
      return all;
    });
    for (const record of records) {
      await terminateProcessGroup(record.child, record.exited);
      try {
        publishWatchResult(record.root, record.path, finishedWatchStatus(record.watching, 1, STOPPED_LINE, this.#now));
      } catch (exc) {
        process.stderr.write(`[git-broker] could not publish watch shutdown: ${pyErrText(exc)}\n`);
      }
    }
  }
}
