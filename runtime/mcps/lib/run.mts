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
}

export interface RunResult {
  /** Undefined when the child was killed (timeout, abort, cap). */
  exitCode: number | undefined;
  signal: string | undefined;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Runs a fixed argv without a shell. Rejects only when the program cannot be started. */
export async function run(file: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  const r = await execa(file, args, {
    reject: false,
    stripFinalNewline: false,
    env: opts.env,
    extendEnv: opts.env === undefined,
    cwd: opts.cwd,
    input: opts.input,
    stdin: opts.input === undefined ? "ignore" : "pipe",
    timeout: opts.timeoutMs,
    maxBuffer: opts.maxBuffer,
    cancelSignal: opts.signal,
  });
  if (r.exitCode === undefined && !r.isTerminated) {
    throw new Error(`could not start ${file}: ${r.cause instanceof Error ? r.cause.message : r.shortMessage}`);
  }
  return { exitCode: r.exitCode, signal: r.signal, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut };
}
