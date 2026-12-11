// Flash broker over stdio MCP: flashes the Corne (crkbd/rev1) from outside
// the session sandbox, which has a private /dev without /dev/ttyACM*.
//
// What it will do, and nothing else: take the hex the session compiled for a
// keymap that exists, check that it is Intel HEX that fits the ATmega32U4's
// application flash, copy it into a broker-owned state directory, and start
// flash-halves.sh beside this file as a systemd user unit. That script waits
// for each half's bootloader and runs avrdude. The session's only inputs are
// the keymap name and the per-half wait.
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
//
// Protocol: MCP 2024-11-05 over stdio, JSON-RPC 2.0 line-delimited.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "flash-halves.sh");
const SYSTEM_BIN = "/run/current-system/sw/bin";
const UNIT = "claude-flash-corne";
const KEYMAP_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const DEFAULT_KEYMAP = "hands-down-se";
const DEFAULT_WAIT_S = 600;
const MIN_WAIT_S = 10;
// Two halves at this wait each stay inside watch.sh's 1750 s, which itself
// stays inside Monitor's 30 min cap.
export const MAX_WAIT_S = 840;
// How long a started unit has to print its first prompt before the start is
// reported as failed, and how old a run's directory gets before removal.
const START_GRACE_MS = 8_000;
const RUN_DIR_MAX_AGE_MS = 24 * 3600 * 1000;
// ATmega32U4: 32 KiB flash, the top 4 KiB hold the Caterina bootloader.
export const APP_FLASH_BYTES = 0x7000;
const MAX_HEX_FILE_BYTES = 256 * 1024;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Args = { [key: string]: Json };

export interface Paths {
  home: string;
  qmkDir: string;
  stateDir: string;
  watcher: string;
}

/** One flash's own directory, so a second start never touches a running one's files. */
export interface RunPaths {
  dir: string;
  events: string;
  log: string;
  hex: string;
}

export function pathsFor(home: string): Paths {
  return {
    home,
    qmkDir: join(home, "Repos/qmk_firmware"),
    stateDir: join(home, ".local/state/flash-broker"),
    watcher: join(home, ".claude/skills/flashing-corne/watch.sh"),
  };
}

export function runPathsFor(stateDir: string, runId: string): RunPaths {
  const dir = join(stateDir, `run-${runId}`);
  return { dir, events: join(dir, "events.txt"), log: join(dir, "flash.log"), hex: join(dir, "firmware.hex") };
}

export function parseArgs(args: Args): { keymap: string; waitS: number } {
  const unexpected = Object.keys(args).filter((k) => k !== "keymap" && k !== "wait_s");
  if (unexpected.length) throw new Error(`unexpected arguments: ${unexpected.sort().join(", ")}`);
  const keymap = args.keymap ?? DEFAULT_KEYMAP;
  if (typeof keymap !== "string" || !KEYMAP_RE.test(keymap)) {
    throw new Error("keymap must be 1-48 letters, digits, '-' or '_', starting with a letter or digit");
  }
  const waitS = args.wait_s ?? DEFAULT_WAIT_S;
  if (typeof waitS !== "number" || !Number.isInteger(waitS) || waitS < MIN_WAIT_S || waitS > MAX_WAIT_S) {
    throw new Error(`wait_s must be a whole number of seconds, ${MIN_WAIT_S}-${MAX_WAIT_S}`);
  }
  return { keymap, waitS };
}

// Strict Intel HEX for an AVR application image: data (00), end of file (01)
// and segment/linear address records, every checksum right, every data byte
// inside application flash, exactly one end-of-file record, last.
export function checkIntelHex(text: string): void {
  const lines = text.split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (!lines.length) throw new Error("hex is empty");
  let base = 0;
  let sawEof = false;
  for (const [n, line] of lines.entries()) {
    const where = `hex line ${n + 1}`;
    if (sawEof) throw new Error(`${where}: data after the end-of-file record`);
    if (!/^:(?:[0-9A-Fa-f]{2}){5,}$/.test(line)) throw new Error(`${where}: not an Intel HEX record`);
    const bytes = Buffer.from(line.slice(1), "hex");
    const len = bytes[0]!;
    if (bytes.length !== len + 5) throw new Error(`${where}: length field does not match`);
    if (bytes.reduce((sum, b) => (sum + b) & 0xff, 0) !== 0) throw new Error(`${where}: bad checksum`);
    const addr = (bytes[1]! << 8) | bytes[2]!;
    const type = bytes[3]!;
    const data = bytes.subarray(4, 4 + len);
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
        base = ((data[0]! << 8) | data[1]!) * 16;
        break;
      case 0x04:
        if (len !== 2) throw new Error(`${where}: bad linear address record`);
        base = ((data[0]! << 8) | data[1]!) * 65536;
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
export function readHex(path: string): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error(`no compiled hex at ${path}: compile the keymap first`);
    if (code === "ELOOP") throw new Error(`${path} is a symlink; refusing it`);
    throw new Error(`can't open ${path}: ${code}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${path} is not a regular file`);
    if (st.size > MAX_HEX_FILE_BYTES) throw new Error(`${path} is ${st.size} bytes, more than any crkbd hex`);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < buf.length) {
      const got = readSync(fd, buf, off, buf.length - off, off);
      if (got === 0) break;
      off += got;
    }
    return buf.subarray(0, off).toString("latin1");
  } finally {
    closeSync(fd);
  }
}

// A new file in a run directory the broker just created; O_EXCL|O_NOFOLLOW
// refuse anything already there.
function writeFresh(path: string, content: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    if (content) writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

function ensureStateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid!()) throw new Error(`${dir} is not a directory this user owns`);
}

function systemctlEnv(home: string): NodeJS.ProcessEnv {
  return { HOME: home, PATH: SYSTEM_BIN, LANG: "C.UTF-8", XDG_RUNTIME_DIR: `/run/user/${process.getuid!()}` };
}

function unitState(home: string): string {
  const done = spawnSync("systemctl", ["--user", "show", "--property=ActiveState", `${UNIT}.service`], {
    encoding: "utf8", env: systemctlEnv(home), timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
  });
  if (done.status !== 0) throw new Error(`systemctl could not answer about ${UNIT}.service: ${(done.stderr ?? "").trim().slice(0, 300)}`);
  return /ActiveState=(\S+)/.exec(done.stdout)?.[1] ?? "unknown";
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// systemd-run --no-block returns before the unit's namespace setup and exec,
// so a unit that never starts would still look started. flash-halves.sh
// prints its first prompt at once: wait for it, or say why it is missing.
function awaitFirstPrompt(home: string, run: RunPaths): void {
  const deadline = Date.now() + START_GRACE_MS;
  for (;;) {
    if (statSync(run.events).size > 0) return;
    const state = unitState(home);
    if (state === "failed" || Date.now() > deadline) {
      let log = "";
      try {
        log = readFileSync(run.log, "utf8").trim().slice(-500);
      } catch {
        log = "";
      }
      throw new Error(`${UNIT}.service printed nothing (state ${state}); the flash did not start. ` +
        `See journalctl --user -u ${UNIT}${log ? `; its log ends: ${log}` : ""}`);
    }
    sleepMs(200);
  }
}

// Run directories older than a day. A run lasts at most 2 * MAX_WAIT_S plus
// RuntimeMaxSec slack, far less, so a running one is never removed.
function pruneOldRuns(stateDir: string): void {
  const now = Date.now();
  for (const name of readdirSync(stateDir)) {
    const m = /^run-(\d+)-[0-9a-f]{8}$/.exec(name);
    if (m && now - Number(m[1]) > RUN_DIR_MAX_AGE_MS) rmSync(join(stateDir, name), { recursive: true, force: true });
  }
}

export function startArgv(home: string, run: RunPaths, waitS: number, user: string): string[] {
  const env = [`HOME=${home}`, `USER=${user}`, "LANG=C.UTF-8",
    `PATH=/etc/profiles/per-user/${user}/bin:${SYSTEM_BIN}`,
    `HEX=${run.hex}`, `LOG=${run.log}`, `WAIT_S=${waitS}`];
  const props = [
    "Type=exec", `RuntimeMaxSec=${2 * waitS + 300}`, "Description=flash-broker: flash the Corne",
    `StandardOutput=append:${run.events}`, `StandardError=append:${run.log}`,
    "NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=read-only", `ReadWritePaths=${run.dir}`,
  ];
  return ["--user", "--no-block", "--collect", `--unit=${UNIT}`, "--expand-environment=no",
    ...props.flatMap((prop) => ["-p", prop]),
    "--", `${SYSTEM_BIN}/env`, "-i", ...env, `${SYSTEM_BIN}/bash`, SCRIPT];
}

function toolFlash(args: Args): string {
  const { keymap, waitS } = parseArgs(args);
  const me = userInfo();
  const p = pathsFor(me.homedir);
  const keymapDir = join(p.qmkDir, "keyboards/crkbd/keymaps", keymap);
  let isDir = false;
  try {
    isDir = lstatSync(keymapDir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new Error(`no keymap directory ${keymapDir}`);
  const built = join(p.qmkDir, ".build", `crkbd_rev1_${keymap}.hex`);
  const hex = readHex(built);
  checkIntelHex(hex);

  // An early, friendlier answer only. What keeps two flashes apart is
  // systemd-run refusing a second unit under the same name, and each run
  // having its own directory, so a refused start never touches the running
  // one's files.
  const state = unitState(p.home);
  if (state === "active" || state === "activating" || state === "deactivating") {
    throw new Error("a flash is already running; call flash_corne_stop first, or let it finish");
  }
  ensureStateDir(p.stateDir);
  pruneOldRuns(p.stateDir);
  const run = runPathsFor(p.stateDir, `${Date.now()}-${randomBytes(4).toString("hex")}`);
  mkdirSync(run.dir, { mode: 0o700 });
  writeFresh(run.hex, hex);
  writeFresh(run.log, "");
  writeFresh(run.events, "");
  if (state === "failed") {
    spawnSync("systemctl", ["--user", "reset-failed", `${UNIT}.service`], {
      env: systemctlEnv(p.home), timeout: 30_000, stdio: "ignore",
    });
  }
  const done = spawnSync("systemd-run", startArgv(p.home, run, waitS, me.username), {
    encoding: "utf8", env: systemctlEnv(p.home), timeout: 60_000, stdio: ["ignore", "pipe", "pipe"],
  });
  if (done.status !== 0) throw new Error(`systemd-run could not start ${UNIT}.service: ${(done.stderr ?? "").trim().slice(0, 500)}`);
  awaitFirstPrompt(p.home, run);
  return [
    `Flashing ${keymap} (${built}). Waiting up to ${waitS}s per half for its bootloader.`,
    `Events: ${run.events}`,
    `Log: ${run.log}`,
    `Follow it with Monitor: bash ${p.watcher} ${run.events}`,
  ].join("\n");
}

function toolStop(args: Args): string {
  if (Object.keys(args).length) throw new Error("flash_corne_stop takes no arguments");
  const home = userInfo().homedir;
  const done = spawnSync("systemctl", ["--user", "stop", `${UNIT}.service`], {
    encoding: "utf8", env: systemctlEnv(home), timeout: 60_000, stdio: ["ignore", "pipe", "pipe"],
  });
  return stopOutcome(done.status, done.stderr ?? "");
}

/** systemctl's exit 5 is "not loaded": with --collect a finished flash is unloaded, so nothing was running. */
export function stopOutcome(status: number | null, stderr: string): string {
  if (status === 0) return `Stopped ${UNIT}.service.`;
  if (status === 5) return `No flash was running (${UNIT}.service is not loaded).`;
  throw new Error(`systemctl could not stop ${UNIT}.service: ${stderr.trim().slice(0, 300)}`);
}

const TOOLS: Json[] = [
  {
    name: "flash_corne",
    description:
      "Flashes the Corne (crkbd/rev1) with the hex the session already compiled for a keymap " +
      "(qmk compile -kb crkbd/rev1 -km <keymap>, in the session's own Bash). Checks the hex, " +
      "starts the flash outside the sandbox and returns at once with the events file; follow " +
      "that with Monitor and the watcher command it names. The user presses reset on each half.",
    inputSchema: {
      type: "object",
      properties: {
        keymap: { type: "string", description: `Keymap under keyboards/crkbd/keymaps (default ${DEFAULT_KEYMAP}).` },
        wait_s: { type: "integer", minimum: MIN_WAIT_S, maximum: MAX_WAIT_S, description: `Seconds to wait for each half's bootloader (default ${DEFAULT_WAIT_S}).` },
      },
      additionalProperties: false,
    },
  },
  {
    name: "flash_corne_stop",
    description: "Stops a running Corne flash. Its events file then ends in ❌.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

const HANDLERS: { [name: string]: (args: Args) => string } = {
  flash_corne: toolFlash,
  flash_corne_stop: toolStop,
};

function respond(id: Json, body: { result?: Json; error?: Json }): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n");
}

function handle(msg: { [key: string]: Json }): void {
  const id = msg.id ?? null;
  const method = msg.method;
  if (method === "initialize") {
    respond(id, { result: { protocolVersion: "2024-11-05", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "flash-broker", version: "1.0.0" } } });
  } else if (method === "tools/list") {
    respond(id, { result: { tools: TOOLS } });
  } else if (method === "tools/call" && msg.id !== undefined) {
    const params = (msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)) ? msg.params : {};
    const name = typeof params.name === "string" ? params.name : "";
    const handler = HANDLERS[name];
    if (!handler) {
      respond(id, { error: { code: -32601, message: `Unknown tool: ${name}` } });
      return;
    }
    const raw = params.arguments;
    const args: Args = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    try {
      respond(id, { result: { content: [{ type: "text", text: handler(args) }] } });
    } catch (e) {
      respond(id, { result: { content: [{ type: "text", text: `ERROR: ${(e as Error).message}` }], isError: true } });
    }
  } else if (msg.id !== undefined && !String(method).startsWith("notifications/")) {
    respond(id, { error: { code: -32601, message: `Method not found: ${String(method)}` } });
  }
}

function main(): void {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let msg: Json;
    try {
      msg = JSON.parse(line) as Json;
    } catch {
      return;
    }
    if (msg && typeof msg === "object" && !Array.isArray(msg)) handle(msg);
  });
}

// ~/.claude/mcps is a symlink to runtime/mcps, so compare real paths.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
