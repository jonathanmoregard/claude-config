// node --test tests/ts/flash-broker.test.mts
//
// runtime/mcps/flash-broker/server.mts: what the session may hand the broker
// (keymap, wait), what it accepts as firmware, and the unit it starts. The
// flash itself needs the keyboard and a press on reset; the agent e2e covers
// the session side, not this file.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  APP_FLASH_BYTES, checkIntelHex, MAX_WAIT_S, parseArgs, pathsFor, readHex, runPathsFor, startArgv, stopOutcome,
} from "../../runtime/mcps/flash-broker/server.mts";

const SERVER = join(import.meta.dirname, "../../runtime/mcps/flash-broker/server.mts");
const HALVES = join(import.meta.dirname, "../../runtime/mcps/flash-broker/flash-halves.sh");
const WATCH = join(import.meta.dirname, "../../runtime/skills/flashing-corne/watch.sh");
const dir = mkdtempSync(join(tmpdir(), "flash-broker-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** One Intel HEX record with a correct checksum. */
function rec(type: number, addr: number, data: number[] = []): string {
  const bytes = [data.length, (addr >> 8) & 0xff, addr & 0xff, type, ...data];
  const sum = (0x100 - (bytes.reduce((a, b) => a + b, 0) & 0xff)) & 0xff;
  return ":" + Buffer.from([...bytes, sum]).toString("hex").toUpperCase();
}
const EOF = rec(1, 0);
const GOOD = [rec(0, 0, [0x0c, 0x94, 0x34, 0x12]), rec(0, 4, [1, 2]), EOF].join("\n") + "\n";

test("parseArgs: defaults, and a valid keymap and wait", () => {
  assert.deepEqual(parseArgs({}), { keymap: "hands-down-se", waitS: 600 });
  assert.deepEqual(parseArgs({ keymap: "via_2", wait_s: 30 }), { keymap: "via_2", waitS: 30 });
});

test("parseArgs: refuses path-like keymaps, bad waits and unknown fields", () => {
  for (const keymap of ["../x", "a/b", "", ".hidden", "-x", "a b", 7]) {
    assert.throws(() => parseArgs({ keymap }), /keymap must be/, String(keymap));
  }
  for (const wait_s of [0, 9, MAX_WAIT_S + 1, 1.5, "60"]) assert.throws(() => parseArgs({ wait_s }), /wait_s/);
  assert.throws(() => parseArgs({ argv: ["sh"] }), /unexpected arguments: argv/);
});

test("checkIntelHex: accepts a well-formed image, CRLF included", () => {
  checkIntelHex(GOOD);
  checkIntelHex(GOOD.replace(/\n/g, "\r\n"));
  checkIntelHex([rec(0, APP_FLASH_BYTES - 2, [1, 2]), EOF].join("\n"));
});

test("checkIntelHex: refuses anything that is not a fitting AVR image", () => {
  const cases: [string, RegExp][] = [
    ["", /empty/],
    ["-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n", /not an Intel HEX record/],
    [rec(0, 0, [1]).slice(0, -2) + "00\n" + EOF, /bad checksum/],
    [rec(0, 0, [1, 2]), /no end-of-file/],
    [[EOF, rec(0, 0, [1])].join("\n"), /after the end-of-file/],
    [[rec(0, APP_FLASH_BYTES - 1, [1, 2]), EOF].join("\n"), /past application flash/],
    [[rec(4, 0, [0, 1]), rec(0, 0, [1]), EOF].join("\n"), /past application flash/],
    [[rec(2, 0, [0x07, 0x00]), rec(0, 0, [1]), EOF].join("\n"), /past application flash/],
    [[rec(6, 0, [1]), EOF].join("\n"), /type 6 is not allowed/],
    [":0300000001\n" + EOF, /length field/],
  ];
  for (const [text, err] of cases) assert.throws(() => checkIntelHex(text), err, JSON.stringify(text.slice(0, 40)));
});

test("readHex: reads a regular file, refuses symlinks, directories and missing files", () => {
  const real = join(dir, "real.hex");
  writeFileSync(real, GOOD);
  assert.equal(readHex(real), GOOD);
  const link = join(dir, "link.hex");
  symlinkSync(real, link);
  assert.throws(() => readHex(link), /symlink/);
  assert.throws(() => readHex(dir), /not a regular file/);
  assert.throws(() => readHex(join(dir, "missing.hex")), /compile the keymap first/);
});

test("startArgv: fixed script, the run's own files, hardened, nothing from the session but the wait", () => {
  const p = pathsFor("/home/u");
  const run = runPathsFor(p.stateDir, "1-abcdef01");
  const argv = startArgv(p.home, run, 120, "u");
  const at = argv.indexOf("--");
  const props = argv.slice(0, at).filter((_, i, a) => a[i - 1] === "-p");
  const dir = "/home/u/.local/state/flash-broker/run-1-abcdef01";
  assert.ok(props.includes(`StandardOutput=append:${dir}/events.txt`));
  assert.ok(props.includes(`ReadWritePaths=${dir}`));
  for (const want of ["NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=read-only", "RuntimeMaxSec=540"]) {
    assert.ok(props.includes(want), want);
  }
  const cmd = argv.slice(at + 1);
  assert.equal(cmd[0], "/run/current-system/sw/bin/env");
  assert.equal(cmd[1], "-i");
  assert.ok(cmd.includes(`HEX=${dir}/firmware.hex`));
  assert.ok(cmd.includes("WAIT_S=120"));
  assert.match(cmd[cmd.length - 1]!, /\/mcps\/flash-broker\/flash-halves\.sh$/);
});

test("MAX_WAIT_S: both halves fit inside watch.sh's deadline", () => {
  const watch = readFileSync(WATCH, "utf8");
  const deadline = Number(/deadline=\$\(\(SECONDS \+ (\d+)\)\)/.exec(watch)?.[1]);
  assert.ok(deadline > 0, "watch.sh deadline not found");
  assert.ok(2 * MAX_WAIT_S + 30 < deadline, `2 * ${MAX_WAIT_S} + 30 >= ${deadline}`);
});

/** Runs watch.sh on an events file another process fills, returns its stdout and how it ended. */
function watch(lines: string[]): { out: string[]; status: number | null } {
  const events = join(dir, `events-${Math.random()}.txt`);
  writeFileSync(events, lines.join("\n") + "\n");
  const done = spawnSync("bash", [WATCH, events], { encoding: "utf8", timeout: 10_000 });
  return { out: done.stdout.trim().split("\n"), status: done.status };
}

test("watch.sh: stops after the final ✅ or ❌, not after the left half's ✅", () => {
  const left = "✅ Left flashed. 👉 Move cable to RIGHT half, press reset.";
  const ok = watch(["👉 Cable in LEFT half, press reset.", left, "✅ Flash complete. Cable back to left half.", "after"]);
  assert.equal(ok.status, 0);
  assert.deepEqual(ok.out.slice(1), [left, "✅ Flash complete. Cable back to left half."]);
  const bad = watch(["👉 Cable in LEFT half, press reset.", "❌ LEFT: no bootloader within 10s, stopped", "after"]);
  assert.equal(bad.status, 0);
  assert.equal(bad.out[bad.out.length - 1], "❌ LEFT: no bootloader within 10s, stopped");
});

/** Starts flash-halves.sh with a stub avrdude and no /dev/ttyACM*, as in the sandbox. */
function flashHalves(waitS: string): { child: ReturnType<typeof spawn>; out: () => string[] } {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "avrdude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  const hex = join(dir, "fw.hex");
  writeFileSync(hex, GOOD);
  let buf = "";
  const child = spawn("bash", [HALVES], {
    env: { PATH: `${bin}:/run/current-system/sw/bin:/usr/bin:/bin`, HEX: hex, LOG: join(dir, "halves.log"), WAIT_S: waitS },
    stdio: ["ignore", "pipe", "ignore"],
  });
  child.stdout!.on("data", (d: Buffer) => { buf += d.toString(); });
  return { child, out: () => buf.trim().split("\n") };
}

function ended(child: ReturnType<typeof spawn>): Promise<number | null> {
  return new Promise((resolve) => child.on("exit", (code) => resolve(code)));
}

test("flash-halves.sh: no bootloader ends in exactly one ❌", { skip: existsSync("/dev/ttyACM0") && "a board is attached" }, async () => {
  const { child, out } = flashHalves("1");
  assert.equal(await ended(child), 1);
  const lines = out();
  assert.equal(lines[0], "👉 Cable in LEFT half, press reset.");
  assert.equal(lines.filter((l) => l.startsWith("❌")).length, 1);
  assert.match(lines[lines.length - 1]!, /^❌ LEFT: no bootloader within 1s/);
});

test("flash-halves.sh: a stop (SIGTERM) ends in exactly one ❌", { skip: existsSync("/dev/ttyACM0") && "a board is attached" }, async () => {
  const { child, out } = flashHalves("60");
  await new Promise((r) => setTimeout(r, 500));
  child.kill("SIGTERM");
  assert.equal(await ended(child), 143);
  const lines = out();
  assert.equal(lines.filter((l) => l.startsWith("❌")).length, 1);
  assert.match(lines[lines.length - 1]!, /^❌ flash stopped \(exit 143\)/);
});

test("stopOutcome: a finished (unloaded, exit 5) flash is not an error; other failures are", () => {
  assert.match(stopOutcome(0, ""), /^Stopped/);
  assert.match(stopOutcome(5, "Unit claude-flash-corne.service not loaded."), /No flash was running/);
  assert.throws(() => stopOutcome(1, "Failed to connect to bus"), /could not stop.*bus/);
});

test("server: started through a symlink (as ~/.claude/mcps), lists its two tools and refuses unknown ones", () => {
  const link = join(dir, "server-link.mts");
  symlinkSync(SERVER, link);
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "run", arguments: {} } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "flash_corne", arguments: { keymap: "../../etc" } } },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n";
  const done = spawnSync(process.execPath, [link], { input, encoding: "utf8", timeout: 20_000 });
  const out = done.stdout.trim().split("\n").map((l) => JSON.parse(l) as { id: number; result?: { tools?: { name: string }[]; isError?: boolean; content?: { text: string }[] }; error?: { message: string } });
  const byId = new Map(out.map((m) => [m.id, m]));
  assert.equal(byId.size, 4);
  assert.deepEqual(byId.get(2)!.result!.tools!.map((t) => t.name), ["flash_corne", "flash_corne_stop"]);
  assert.match(byId.get(3)!.error!.message, /Unknown tool: run/);
  assert.equal(byId.get(4)!.result!.isError, true);
  assert.match(byId.get(4)!.result!.content![0]!.text, /keymap must be/);
});
