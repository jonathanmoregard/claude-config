// Child processes: always an argv the broker built, never a shell. Git runs in
// its own session so a timeout or a cancellation reaches the whole group.
import { type ChildProcess, spawn } from "node:child_process";
import { constants } from "node:os";

import { decodeText, pyStrip } from "./py.mts";

export type Env = Record<string, string>;

export interface RunResult { rc: number; stdout: string; stderr: string }

export interface RunOptions {
  cwd?: string;
  /** Descriptors the child receives as fd 3, 4, ... in order. */
  passFds?: readonly number[];
  /** Aborts on an MCP cancellation: the process group gets SIGTERM. */
  signal?: AbortSignal;
}

export type RunArgv = (argv: readonly string[], env: Env, timeoutMs: number, opts?: RunOptions) => Promise<RunResult>;

/** Sends one signal to a process group; the default is process.kill(-pgid). */
export type KillGroup = (pgid: number, signal: NodeJS.Signals) => void;

const defaultKillGroup: KillGroup = (pgid, sig) => { process.kill(-pgid, sig); };

function errCode(err: unknown): string {
  return typeof err === "object" && err !== null ? String((err as { code?: unknown }).code ?? "") : "";
}

export function returnCode(child: ChildProcess): number {
  if (child.exitCode !== null) return child.exitCode;
  const sig = child.signalCode;
  return sig === null ? 1 : -(constants.signals[sig] ?? 1);
}

export function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Spawn and wait until the process exists, so a missing binary raises like Popen does. */
export async function spawnStarted(
  argv: readonly string[], options: Parameters<typeof spawn>[2],
): Promise<ChildProcess> {
  const [file, ...args] = argv;
  const child = spawn(file ?? "", args, options);
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    // The raw errno error: callers render it as the OSError Python would raise.
    child.once("error", reject);
  });
  child.on("error", () => { /* reported through exit codes */ });
  return child;
}

interface Collected { stdout: Buffer[]; stderr: Buffer[]; closed: Promise<void> }

function collect(child: ChildProcess): Collected {
  const out: Collected = {
    stdout: [],
    stderr: [],
    closed: new Promise((resolve) => child.once("close", () => resolve())),
  };
  child.stdout?.on("data", (d: Buffer) => out.stdout.push(d));
  child.stderr?.on("data", (d: Buffer) => out.stderr.push(d));
  return out;
}

const within = (p: Promise<void>, ms: number): Promise<boolean> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void p.then(() => { clearTimeout(timer); resolve(true); });
  });

/**
 * Signal the child's process group, falling back to the child itself when
 * group signalling fails for a reason other than the group being gone.
 */
export function signalGroup(child: ChildProcess, sig: NodeJS.Signals, killGroup: KillGroup = defaultKillGroup): void {
  const pid = child.pid;
  let groupFailed = false;
  if (pid !== undefined) {
    try {
      killGroup(pid, sig);
      return;
    } catch (err) {
      if (errCode(err) === "ESRCH") return;
      groupFailed = true;
    }
  }
  if (hasExited(child) || pid === undefined) return;
  try {
    process.kill(pid, sig);
  } catch (err) {
    if (errCode(err) === "ESRCH") return;
    const detail = groupFailed ? " after process-group signaling failed" : "";
    throw new Error(`could not terminate Git subprocess${detail}`, { cause: err });
  }
}

/** Run a prevalidated argv directly in its own session; never a shell. */
export async function runArgv(
  argv: readonly string[], env: Env, timeoutMs: number, opts: RunOptions = {}, killGroup: KillGroup = defaultKillGroup,
): Promise<RunResult> {
  const child = await spawnStarted(argv, {
    env,
    cwd: opts.cwd,
    detached: true,
    stdio: ["ignore", "pipe", "pipe", ...(opts.passFds ?? [])],
  });
  const io = collect(child);
  const cancel = (): void => {
    try {
      signalGroup(child, "SIGTERM", killGroup);
    } catch (err) {
      process.stderr.write(`[git-broker] cancellation could not terminate Git: ${String(err)}\n`);
    }
  };
  if (opts.signal?.aborted) cancel();
  opts.signal?.addEventListener("abort", cancel, { once: true });
  try {
    const finished = await within(io.closed, Math.max(1, timeoutMs));
    if (finished) {
      return { rc: returnCode(child), stdout: decodeText(Buffer.concat(io.stdout)), stderr: decodeText(Buffer.concat(io.stderr)) };
    }
    signalGroup(child, "SIGTERM", killGroup);
    if (!(await within(io.closed, 2000))) {
      signalGroup(child, "SIGKILL", killGroup);
      if (!(await within(io.closed, 2000))) {
        process.stderr.write("[git-broker] Git timeout fallback: pipes remain open; giving up reaping to keep MCP responsive\n");
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }
    }
    const warning = `[git-broker] Git operation exceeded timeout of ${timeoutMs} ms. `
      + "Timeout or cancellation is not rollback; inspect repository state before retrying.";
    const stderr = pyStrip(`${decodeText(Buffer.concat(io.stderr))}\n${warning}`);
    return { rc: 124, stdout: decodeText(Buffer.concat(io.stdout)), stderr };
  } finally {
    opts.signal?.removeEventListener("abort", cancel);
  }
}

export interface Captured { rc: number; stdout: Buffer; stderr: Buffer; timedOut: boolean }

/** subprocess.run(capture_output=True, timeout=...): on timeout the child is killed and reaped. */
export async function capture(
  argv: readonly string[],
  opts: { env?: Env; input?: string; timeoutMs: number; cwd?: string },
): Promise<Captured> {
  const child = await spawnStarted(argv, {
    env: opts.env ?? (process.env as Env),
    cwd: opts.cwd,
    stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  const io = collect(child);
  if (opts.input !== undefined) {
    child.stdin?.on("error", () => { /* the child may exit without reading */ });
    child.stdin?.end(opts.input, "utf8");
  }
  const finished = await within(io.closed, opts.timeoutMs);
  if (!finished) {
    child.kill("SIGKILL");
    await io.closed;
  }
  return { rc: returnCode(child), stdout: Buffer.concat(io.stdout), stderr: Buffer.concat(io.stderr), timedOut: !finished };
}

/** SIGTERM the group, wait 5 s, then SIGKILL it and wait 2 s more. */
export async function terminateProcessGroup(child: ChildProcess, exited: Promise<void>): Promise<void> {
  if (hasExited(child)) return;
  const pid = child.pid;
  const send = (sig: NodeJS.Signals): boolean => {
    try {
      if (pid !== undefined) process.kill(-pid, sig);
      return true;
    } catch {
      try { return child.kill(sig); } catch { return false; }
    }
  };
  if (!send("SIGTERM")) return;
  if (await within(exited, 5000)) return;
  if (!send("SIGKILL")) return;
  await within(exited, 2000);
}
