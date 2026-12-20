// The broker's own bare mirror of the canonical remote, and the campaign setup run on it.
//
// Sandboxed sessions can write the config checkout, and git runs programs its
// config names, so the broker never runs git there (gitsecurityboundary(7)).
// It keeps its own mirror outside every sandbox write root, fetched from the
// canonical remote by URL and refspec, with no agent socket, a scrubbed
// environment, and command-line overrides of what config could make git run.
import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";

import { run } from "../lib/run.mts";
import { type Host, runEnv, SHA } from "./policy.mts";

const WATCHDOG = fileURLToPath(new URL("./group-watchdog.mts", import.meta.url));
const GIT_OVERRIDES = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "credential.helper=", "-c", "core.pager=cat",
  "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "fetch.recurseSubmodules=false"];

/** A campaign's setup: it holds the mirror lock on lockFd, and stops at its next git once signal aborts. */
export interface Setup extends Host {
  lockFd: number;
  signal: AbortSignal;
}

export function checkCancel(s: Setup): void {
  if (s.signal.aborted) throw new Error("cancelled during campaign setup");
}

// Every path the broker or the systemd manager writes lies in stateDir, outside
// every sandbox write root: in a shared root such as /tmp, a planted symlink or
// a guessed campaign name redirected those writes into the owner's files.
export function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const st = lstatSync(path);
  if (!st.isDirectory() || st.uid !== process.getuid!() || st.mode & 0o077) {
    throw new Error(`BROKEN safety boundary: ${path} is not a private directory of this user`);
  }
  return path;
}

/**
 * git ARGS on the mirror's terms, under group-watchdog.mts in a process group of
 * its own: the group is killed whole at the timeout, and holds the mirror lock
 * (fd 3) while any of it lives, even past the broker's death.
 */
export async function gitRun(s: Setup, args: string[], { timeoutSec = 60, protocol = "file" } = {}) {
  checkCancel(s);
  const state = s.policy.stateDir;
  const r = await execa(process.execPath, ["--no-warnings", WATCHDOG, String(timeoutSec), s.tools.git, ...GIT_OVERRIDES, ...args], {
    env: {
      PATH: s.policy.path.join(":"), LANG: "C.UTF-8", HOME: join(state, "home"), GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(state, "gitconfig"), GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: protocol,
      GIT_PROTOCOL_FROM_USER: "0", GIT_NO_LAZY_FETCH: "1",
    },
    extendEnv: false,
    detached: true,
    reject: false,
    // execa types an inherited fd as 3-9 only; node passes any open one.
    stdio: ["ignore", "pipe", "pipe", s.lockFd as 3],
  });
  if (r.signal === "SIGKILL") throw new Error(`git ${args.find((a) => !a.startsWith("-"))} timed out after ${timeoutSec}s`);
  return { ok: r.exitCode === 0, stdout: r.stdout, stderr: r.stderr.trim().slice(0, 300) };
}

const git = (s: Setup, ...args: string[]) => gitRun(s, [`--git-dir=${s.policy.mirror}`, ...args]);

export async function updateMirror(s: Setup): Promise<void> {
  const state = privateDir(s.policy.stateDir);
  privateDir(join(state, "home"));
  writeFileSync(join(state, "gitconfig"), "[safe]\n\tbareRepository = explicit\n");
  let exists = true;
  try {
    lstatSync(s.policy.mirror);
  } catch {
    exists = false;
  }
  if (!exists) {
    const init = await gitRun(s, ["init", "--quiet", "--bare", "--template=", s.policy.mirror]);
    if (!init.ok) throw new Error(`could not create the mirror: ${init.stderr}`);
  }
  // Fail closed: stale refs must never stand in for what origin holds now.
  const url = s.policy.remoteUrl;
  const fetch = await gitRun(s, [`--git-dir=${s.policy.mirror}`, "fetch", "--quiet", "--prune", "--no-tags", "--no-recurse-submodules",
    url, "+refs/heads/*:refs/remotes/origin/*"], { timeoutSec: 300, protocol: url.slice(0, url.indexOf("://")) });
  if (!fetch.ok) throw new Error(`git fetch ${url} failed: ${fetch.stderr}`);
}

/** REF's full SHA, if origin has it: origin/<branch>, or a commit some origin branch holds. */
export async function resolve(s: Setup, ref: string): Promise<string> {
  if (SHA.test(ref)) {
    if (!(await git(s, "cat-file", "-e", `${ref}^{commit}`)).ok) throw new Error(`${ref} is not a commit on origin (after fetch)`);
    const held = await git(s, "branch", "-r", "--contains", ref);
    if (!held.ok || !held.stdout.trim()) throw new Error(`${ref} is not reachable from any origin branch; push it first`);
    return ref;
  }
  const out = await git(s, "rev-parse", "--verify", "--quiet", `refs/remotes/${ref}^{commit}`);
  if (!out.ok) throw new Error(`${ref} does not exist on origin (after fetch)`);
  return out.stdout.trim();
}

export async function requireFile(s: Setup, sha: string, path: string, missing: string): Promise<void> {
  if (!(await git(s, "cat-file", "-e", `${sha}:${path}`)).ok) throw new Error(missing);
}

/** SHA's scenarioRoot, unpacked at CAMPAIGN/scenarios. */
export async function extractScenarios(s: Setup, sha: string, campaign: string): Promise<void> {
  const dest = join(campaign, "scenarios");
  const tar = join(campaign, "scenarios.tar");
  mkdirSync(dest, { mode: 0o700 });
  const failed = new Error(`could not extract ${s.policy.scenarioRoot} from ${sha}`);
  const archive = await gitRun(s, [`--git-dir=${s.policy.mirror}`, "archive", "--format=tar", `--output=${tar}`, sha, "--", s.policy.scenarioRoot],
    { timeoutSec: 120 });
  if (!archive.ok) throw failed;
  const untar = await run(s.tools.tar, ["-xf", tar, "-C", dest], { env: runEnv(s), timeoutMs: 120_000 });
  rmSync(tar, { force: true });
  if (untar.exitCode !== 0) throw failed;
}

/** A fresh checkout of SHA at CAMPAIGN/harness: the harness stages arms with `git archive`,
 * so it must sit in a repository, and the config repo's own working tree never runs. */
export async function checkoutHarness(s: Setup, sha: string, campaign: string): Promise<string> {
  const dest = join(campaign, "harness");
  await requireFile(s, sha, s.policy.harness, `BROKEN safety boundary: origin/master has no ${s.policy.harness}`);
  for (const args of [["clone", "--quiet", "--shared", "--no-checkout", "--template=", s.policy.mirror, dest],
    ["-C", dest, "checkout", "--quiet", "--detach", sha]]) {
    const done = await gitRun(s, args, { timeoutSec: 120 });
    if (!done.ok) throw new Error(`could not check out the harness at ${sha}: ${done.stderr}`);
  }
  return join(dest, s.policy.harness);
}
