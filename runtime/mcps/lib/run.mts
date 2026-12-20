import { execa } from "execa";

export interface RunOptions {
  /** The child's whole environment; nothing is inherited when given. */
  env?: Record<string, string>;
  cwd?: string;
  input?: string;
  timeoutMs?: number;
  /** Per-stream cap in characters; a child writing past it is stopped. */
  maxBuffer?: number;
  signal?: AbortSignal;
  /** Open descriptors the child inherits as its fd 3, 4, ... in order. */
  fds?: readonly number[];
  /** Also collect stdout and stderr interleaved as written, as `all`. */
  all?: boolean;
  /** Runs the child in a process group of its own, which it leads. */
  detached?: boolean;
}

export interface RunResult {
  /** Undefined when the child was killed (timeout, abort, cap). */
  exitCode: number | undefined;
  signal: string | undefined;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Present when `all` was asked for. */
  all?: string;
}

export interface Started {
  /** Undefined when the program could not be started. */
  pid: number | undefined;
  result: Promise<RunResult>;
}

/** Starts a fixed argv without a shell; `result` rejects only when the program cannot be started. */
export function start(file: string, args: readonly string[], opts: RunOptions = {}): Started {
  const stdin = opts.input === undefined ? "ignore" : "pipe";
  const child = execa(file, args, {
    reject: false,
    stripFinalNewline: false,
    env: opts.env,
    extendEnv: opts.env === undefined,
    cwd: opts.cwd,
    input: opts.input,
    // execa types an inherited descriptor as 3-9 only; spawn takes any open one.
    stdio: [stdin, "pipe", "pipe", ...(opts.fds ?? [])] as unknown as [typeof stdin, "pipe", "pipe"],
    all: opts.all ?? false,
    detached: opts.detached ?? false,
    timeout: opts.timeoutMs,
    maxBuffer: opts.maxBuffer,
    cancelSignal: opts.signal,
  });
  const result = child.then((r) => {
    if (r.exitCode === undefined && !r.isTerminated) {
      throw new Error(`could not start ${file}: ${r.cause instanceof Error ? r.cause.message : r.shortMessage}`);
    }
    const out: RunResult = { exitCode: r.exitCode, signal: r.signal, stdout: String(r.stdout), stderr: String(r.stderr), timedOut: r.timedOut };
    if (opts.all) out.all = String(r.all);
    return out;
  });
  return { pid: child.pid, result };
}

/** Runs a fixed argv without a shell. Rejects only when the program cannot be started. */
export function run(file: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  return start(file, args, opts).result;
}
