// Flash broker: flashes the Corne (crkbd/rev1) from outside the session
// sandbox, which has a private /dev without /dev/ttyACM*.
//
// What it will do, and nothing else: take the hex the session compiled for a
// keymap, check that it is Intel HEX that fits the ATmega32U4's application
// flash, copy it into a broker-owned state directory, and start
// flash-halves.sh beside this file as a systemd user unit. That script waits
// for each half's bootloader and runs avrdude. The session's only inputs are
// the keymap name, the hex's sha256 and the per-half wait.
//
// Why it never compiles: qmk compile runs make on keymap files the session can
// write (rules.mk can run any shell), so compiling outside the sandbox would
// hand the session an escape. Compiling stays in the session's own Bash.
//
// Why the state directory is ~/.local/state/flash-broker: the session sandbox
// can read it (its Monitor follows the events file there) but cannot write it,
// so it cannot plant a symlink where the unsandboxed unit writes.
//
// Residual trust: the firmware itself is session-written code that runs on the
// keyboard. Every flash needs the user to press reset on each half, so the
// user's hand is the per-flash approval.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

import { text } from "../lib/result.mts";
import { run } from "../lib/run.mts";
import { serve } from "../lib/serve.mts";

const SCRIPT = fileURLToPath(new URL("./flash-halves.sh", import.meta.url));
const SYSTEM_BIN = "/run/current-system/sw/bin";
const UNIT = "claude-flash-corne";
const DEFAULT_KEYMAP = "hands-down-se";
const MIN_WAIT_S = 10;
// A unit lives at most RuntimeMaxSec (both halves' waits plus RUN_SLACK_S for
// the writes and the pause between halves), then systemd sends SIGTERM and
// gives it STOP_TIMEOUT_S before SIGKILL. At this wait all of that stays
// inside watch.mts's WATCH_DEADLINE_S, so the watcher never gives up on a
// unit that can still write.
export const MAX_WAIT_S = 780;
// Per half: 0.7 s for udev and up to 40 s for avrdude, which can start just
// before the wait ends; 2 s between halves; the rest for the port to go away.
export const RUN_SLACK_S = 120;
// Longer than avrdude's 40 s timeout, so the SIGTERM trap still prints its ❌.
export const STOP_TIMEOUT_S = 45;
// How long a started unit has to print its first prompt before the start is
// reported as failed, and how old a run's directory gets before removal.
const START_GRACE_MS = 8_000;
const RUN_DIR_MAX_AGE_MS = 24 * 3600 * 1000;
// ATmega32U4: 32 KiB flash, the top 4 KiB hold the Caterina bootloader.
export const APP_FLASH_BYTES = 0x7000;
const MAX_HEX_FILE_BYTES = 256 * 1024;

export const FlashArgs = z.strictObject({
  keymap: z.string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/, "keymap must be 1-48 letters, digits, '-' or '_', starting with a letter or digit")
    .default(DEFAULT_KEYMAP)
    .describe(`Keymap under keyboards/crkbd/keymaps (default ${DEFAULT_KEYMAP}).`),
  sha256: z.string()
    .regex(/^[0-9A-Fa-f]{64}$/, "sha256 must be the 64-hex-digit sha256sum of the hex the session just compiled")
    .toLowerCase()
    .describe("sha256sum of .build/crkbd_rev1_<keymap>.hex, taken right after the compile; a hex with any other hash is refused."),
  wait_s: z.int().min(MIN_WAIT_S).max(MAX_WAIT_S).default(600)
    .describe("Seconds to wait for each half's bootloader (default 600)."),
});

/** Where the broker runs: its user, and the directory it runs systemctl and systemd-run from. */
export interface Deps {
  home: string;
  user: string;
  bin: string;
}

function defaults(): Deps {
  const me = userInfo();
  return { home: me.homedir, user: me.username, bin: SYSTEM_BIN };
}

export function pathsFor(home: string): { qmkDir: string; stateDir: string; watcher: string } {
  return {
    qmkDir: join(home, "Repos/qmk_firmware"),
    stateDir: join(home, ".local/state/flash-broker"),
    watcher: join(home, ".claude/skills/flashing-corne/watch.mts"),
  };
}

/** One flash's own directory, so a second start never touches a running one's files. */
export interface RunPaths {
  dir: string;
  events: string;
  log: string;
  hex: string;
}

export function runPathsFor(stateDir: string, runId: string): RunPaths {
  const dir = join(stateDir, `run-${runId}`);
  return { dir, events: join(dir, "events.txt"), log: join(dir, "flash.log"), hex: join(dir, "firmware.hex") };
}

/** Refuses a hex whose bytes are not the ones the session hashed after its compile. */
export function checkBuild(hex: string, sha256: string, built: string): void {
  const got = createHash("sha256").update(Buffer.from(hex, "latin1")).digest("hex");
  if (got !== sha256) throw new Error(`${built} does not have the sha256 given: compile again and pass its sha256sum`);
}

// Strict Intel HEX for an AVR application image: data (00), end of file (01)
// and segment/linear address records, every checksum right, every data byte
// inside application flash, exactly one end-of-file record, last.
export function checkIntelHex(hex: string): void {
  const lines = hex.split(/\r?\n/);
  while (lines.at(-1) === "") lines.pop();
  if (!lines.length) throw new Error("hex is empty");
  let base = 0;
  let sawEof = false;
  for (const [n, line] of lines.entries()) {
    const where = `hex line ${n + 1}`;
    if (sawEof) throw new Error(`${where}: data after the end-of-file record`);
    if (!/^:(?:[0-9A-Fa-f]{2}){5,}$/.test(line)) throw new Error(`${where}: not an Intel HEX record`);
    const bytes = Buffer.from(line.slice(1), "hex");
    const len = bytes.readUInt8(0);
    if (bytes.length !== len + 5) throw new Error(`${where}: length field does not match`);
    if (bytes.reduce((sum, b) => (sum + b) & 0xff, 0) !== 0) throw new Error(`${where}: bad checksum`);
    const addr = bytes.readUInt16BE(1);
    const type = bytes.readUInt8(3);
    switch (type) {
      case 0x00:
        if (base + addr + len > APP_FLASH_BYTES) throw new Error(`${where}: data past application flash`);
        break;
      case 0x01:
        if (len !== 0) throw new Error(`${where}: end-of-file record with data`);
        sawEof = true;
        break;
      case 0x02:
        if (len !== 2) throw new Error(`${where}: bad segment address record`);
        base = bytes.readUInt16BE(4) * 16;
        break;
      case 0x04:
        if (len !== 2) throw new Error(`${where}: bad linear address record`);
        base = bytes.readUInt16BE(4) * 65536;
        break;
      case 0x03:
      case 0x05:
        if (len !== 4) throw new Error(`${where}: bad start address record`);
        break;
      default:
        throw new Error(`${where}: record type ${type} is not allowed`);
    }
  }
  if (!sawEof) throw new Error("hex has no end-of-file record");
}

// Reads the session-built hex without following a symlink, and only from a
// regular file of bounded size, so it cannot be pointed at another file.
// Until the opened path is known to be the one asked for, every failure gives
// this one answer: an errno, or "it opened but via a symlink", would tell the
// session whether a path behind a symlinked parent exists or is readable.
export function readHex(path: string): string {
  const unreachable = new Error(`no compiled hex at ${path} reached through no symlink: compile the keymap first`);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw unreachable;
  }
  try {
    // The path the kernel opened: a symlinked parent (the session can write
    // ~/Repos) would lead this unsandboxed read elsewhere. Checked on the open
    // descriptor, so nothing can be swapped in between.
    if (readlinkSync(`/proc/self/fd/${fd}`) !== path) throw unreachable;
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${path} is not a regular file`);
    if (st.size > MAX_HEX_FILE_BYTES) throw new Error(`${path} is ${st.size} bytes, more than any crkbd hex`);
    return readFileSync(fd).subarray(0, MAX_HEX_FILE_BYTES).toString("latin1");
  } finally {
    closeSync(fd);
  }
}

/** A new file in a run directory the broker just created: anything already there is refused. */
export function writeFresh(path: string, content: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, content, "latin1");
  } finally {
    closeSync(fd);
  }
}

function ensureStateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.()) throw new Error(`${dir} is not a directory this user owns`);
}

// Run directories older than a day. A run lasts at most RuntimeMaxSec plus
// STOP_TIMEOUT_S, far less, so a running one is never removed.
function pruneOldRuns(stateDir: string): void {
  for (const name of readdirSync(stateDir)) {
    const started = /^run-(\d+)-[0-9a-f]{8}$/.exec(name)?.[1];
    if (started && Date.now() - Number(started) > RUN_DIR_MAX_AGE_MS) rmSync(join(stateDir, name), { recursive: true, force: true });
  }
}

// The unit's RuntimeMaxSec. flash-halves.sh gets it too, so it never starts a
// write that systemd would stop partway.
export function runtimeMaxS(waitS: number): number {
  return 2 * waitS + RUN_SLACK_S;
}

export function startArgv(home: string, run: RunPaths, waitS: number, user: string): string[] {
  const env = [`HOME=${home}`, `USER=${user}`, "LANG=C.UTF-8",
    `PATH=/etc/profiles/per-user/${user}/bin:${SYSTEM_BIN}`,
    `HEX=${run.hex}`, `LOG=${run.log}`, `EVENTS=${run.events}`, `WAIT_S=${waitS}`, `BUDGET_S=${runtimeMaxS(waitS)}`];
  const props = [
    "Type=exec", `RuntimeMaxSec=${runtimeMaxS(waitS)}`, `TimeoutStopSec=${STOP_TIMEOUT_S}`,
    "Description=flash-broker: flash the Corne",
    `StandardOutput=append:${run.events}`, `StandardError=append:${run.log}`,
    "NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=read-only", `ReadWritePaths=${run.dir}`,
  ];
  return ["--user", "--no-block", "--collect", `--unit=${UNIT}`, "--expand-environment=no",
    ...props.flatMap((prop) => ["-p", prop]),
    "--", `${SYSTEM_BIN}/env`, "-i", ...env, `${SYSTEM_BIN}/bash`, SCRIPT];
}

/**
 * The Monitor command. Its shared flock on the events file is the run's lease:
 * flash-halves.sh writes only while someone holds it and ends itself when
 * nobody has for a few seconds, so stopping the Monitor is the abort and a
 * start nobody follows cannot flash. -o keeps the lock off the watcher, so it
 * lives exactly as long as the flock process Monitor runs.
 */
export function watchCommand(node: string, watcher: string, events: string): string {
  return `${SYSTEM_BIN}/flock -o -s ${events} ${node} ${watcher} ${events}`;
}

class Host {
  readonly deps: Deps;
  constructor(deps: Deps) {
    this.deps = deps;
  }

  systemctl(...args: string[]): ReturnType<typeof run> {
    return run(join(this.deps.bin, "systemctl"), ["--user", ...args], { env: this.env(), timeoutMs: 30_000 });
  }

  systemdRun(args: string[]): ReturnType<typeof run> {
    return run(join(this.deps.bin, "systemd-run"), args, { env: this.env(), timeoutMs: 60_000 });
  }

  async unitState(): Promise<string> {
    const r = await this.systemctl("show", "--property=ActiveState", `${UNIT}.service`);
    if (r.exitCode !== 0) throw new Error(`systemctl could not answer about ${UNIT}.service: ${r.stderr.trim().slice(0, 300)}`);
    return /ActiveState=(\S+)/.exec(r.stdout)?.[1] ?? "unknown";
  }

  private env(): Record<string, string> {
    return { HOME: this.deps.home, PATH: SYSTEM_BIN, LANG: "C.UTF-8", XDG_RUNTIME_DIR: `/run/user/${process.getuid?.()}` };
  }
}

// systemd-run --no-block returns before the unit's namespace setup and exec,
// so a unit that never starts would still look started. flash-halves.sh
// prints its first prompt at once: wait for it, or say why it is missing.
async function awaitFirstPrompt(host: Host, run: RunPaths): Promise<void> {
  const deadline = Date.now() + START_GRACE_MS;
  for (;;) {
    if (statSync(run.events).size > 0) return;
    const state = await host.unitState();
    if (state === "failed" || Date.now() > deadline) {
      let log = "";
      try {
        log = readFileSync(run.log, "utf8").trim().slice(-500);
      } catch {
        // no log to quote
      }
      // No cleanup: a worker that starts late finds nobody following it and ends itself.
      throw new Error(`${UNIT}.service printed nothing (state ${state}); the flash did not start. ` +
        `See journalctl --user -u ${UNIT}${log ? `; its log ends: ${log}` : ""}`);
    }
    await sleep(200);
  }
}

async function flash(host: Host, args: z.output<typeof FlashArgs>): Promise<string> {
  const { home, user } = host.deps;
  const p = pathsFor(home);
  // No check of the keymap's source directory: it would follow symlinked
  // parents and say whether a path exists. The keymap pattern bounds the name,
  // and readHex refuses a hex reached through any symlink.
  const built = join(p.qmkDir, ".build", `crkbd_rev1_${args.keymap}.hex`);
  const hex = readHex(built);
  checkIntelHex(hex);
  // The bytes the session hashed right after its compile, not whatever a later
  // build or an older one left at the shared path.
  checkBuild(hex, args.sha256, built);

  // An early, friendlier answer only. What keeps two flashes apart is
  // systemd-run refusing a second unit under the same name, and each run
  // having its own directory, so a refused start never touches the running
  // one's files.
  const state = await host.unitState();
  if (state === "active" || state === "activating" || state === "deactivating") {
    throw new Error("a flash is already running; let it finish (one nobody follows ends itself within a minute)");
  }
  ensureStateDir(p.stateDir);
  pruneOldRuns(p.stateDir);
  const run = runPathsFor(p.stateDir, `${Date.now()}-${randomBytes(4).toString("hex")}`);
  mkdirSync(run.dir, { mode: 0o700 });
  writeFresh(run.hex, hex);
  writeFresh(run.log, "");
  writeFresh(run.events, "");
  if (state === "failed") await host.systemctl("reset-failed", `${UNIT}.service`);
  const started = await host.systemdRun(startArgv(home, run, args.wait_s, user));
  if (started.exitCode !== 0) throw new Error(`systemd-run could not start ${UNIT}.service: ${started.stderr.trim().slice(0, 500)}`);
  await awaitFirstPrompt(host, run);
  return [
    `Flashing ${args.keymap} (${built}). Waiting up to ${args.wait_s}s per half for its bootloader.`,
    `Events: ${run.events}`,
    `Log: ${run.log}`,
    `Follow it with Monitor: ${watchCommand(process.execPath, p.watcher, run.events)}`,
  ].join("\n");
}

export function createServer(deps: Deps = defaults()): McpServer {
  const host = new Host(deps);
  const server = new McpServer({ name: "flash-broker", version: "2.0.0" });
  server.registerTool(
    "flash_corne",
    {
      description:
        "Flashes the Corne (crkbd/rev1) with the hex the session already compiled for a keymap " +
        "(qmk compile -kb crkbd/rev1 -km <keymap>, in the session's own Bash), named by its sha256sum. Checks the hex, " +
        "starts the flash outside the sandbox and returns at once with the events file; follow " +
        "that with Monitor and the watcher command it names; the flash runs only while that watcher " +
        "follows it, so stopping the Monitor aborts it. The user presses reset on each half.",
      inputSchema: FlashArgs,
    },
    async (args) => text(await flash(host, args)),
  );
  return server;
}

if (import.meta.main) serve(() => createServer());
