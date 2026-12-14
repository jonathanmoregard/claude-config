// node --test tests/ts/flash-broker.test.mts
//
// runtime/mcps/flash-broker/server.mts: what the session may hand the broker
// (keymap, wait), what it accepts as firmware, and the unit it starts. The
// flash itself needs the keyboard and a press on reset; the agent e2e covers
// the session side, not this file.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  APP_FLASH_BYTES, checkBuild, checkIntelHex, isRunningRun, MAX_WAIT_S, runIdFromEvents, parseArgs, pathsFor, readHex, RUN_SLACK_S, runPathsFor, startArgv,
  STOP_TIMEOUT_S, stopOutcome,
} from "../../runtime/mcps/flash-broker/server.mts";
import { WATCH_DEADLINE_S } from "../../runtime/skills/flashing-corne/watch.mts";

const SERVER = join(import.meta.dirname, "../../runtime/mcps/flash-broker/server.mts");
const HALVES = join(import.meta.dirname, "../../runtime/mcps/flash-broker/flash-halves.sh");
const WATCH = join(import.meta.dirname, "../../runtime/skills/flashing-corne/watch.mts");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "flash-broker-test-")));
after(() => rmSync(dir, { recursive: true, force: true }));

/** One Intel HEX record with a correct checksum. */
function rec(type: number, addr: number, data: number[] = []): string {
  const bytes = [data.length, (addr >> 8) & 0xff, addr & 0xff, type, ...data];
  const sum = (0x100 - (bytes.reduce((a, b) => a + b, 0) & 0xff)) & 0xff;
  return ":" + Buffer.from([...bytes, sum]).toString("hex").toUpperCase();
}
const EOF = rec(1, 0);
const GOOD = [rec(0, 0, [0x0c, 0x94, 0x34, 0x12]), rec(0, 4, [1, 2]), EOF].join("\n") + "\n";

const SHA = "ab".repeat(32);

test("parseArgs: defaults, and a valid keymap, wait and sha256", () => {
  assert.deepEqual(parseArgs({ sha256: SHA }), { keymap: "hands-down-se", waitS: 600, sha256: SHA });
  assert.deepEqual(parseArgs({ keymap: "via_2", wait_s: 30, sha256: SHA.toUpperCase() }), { keymap: "via_2", waitS: 30, sha256: SHA });
});

test("parseArgs: the sha256 of the compiled hex is required", () => {
  for (const sha256 of [undefined, "", "ab", SHA + "0", "zz".repeat(32), 7]) {
    assert.throws(() => parseArgs(sha256 === undefined ? {} : { sha256 }), /sha256 must be/, String(sha256));
  }
});

test("checkBuild: accepts the bytes that were hashed, refuses any others", () => {
  const sha = createHash("sha256").update(GOOD).digest("hex");
  checkBuild(GOOD, sha, "x.hex");
  assert.throws(() => checkBuild(GOOD.replace("0C94", "0C95"), sha, "x.hex"), (e: Error) =>
    /does not have the sha256 given/.test(e.message) && !/[0-9a-f]{64}/.test(e.message));
});

test("runIdFromEvents and isRunningRun: a stop acts only on the run it names", () => {
  const state = "/home/u/.local/state/flash-broker";
  const events = `${state}/run-1700000000000-abcdef01/events.txt`;
  assert.equal(runIdFromEvents(state, events), "1700000000000-abcdef01");
  for (const bad of [undefined, 3, `${state}/run-1-abcdef01/flash.log`, `/tmp/run-1-abcdef01/events.txt`,
    `${state}/run-1-abcdef01/../run-2-abcdef01/events.txt`, `${state}/run-x/events.txt`]) {
    assert.throws(() => runIdFromEvents(state, bad), /events must be/, String(bad));
  }
  const mine = "ActiveState=active\nDescription=flash-broker: flash the Corne, run 1-abcdef01\n";
  assert.equal(isRunningRun(mine, "1-abcdef01"), true);
  assert.equal(isRunningRun(mine, "2-abcdef01"), false, "another session's run");
  assert.equal(isRunningRun(mine.replace("=active", "=inactive"), "1-abcdef01"), true, "queued, its start job pending");
  assert.equal(isRunningRun(mine.replace("=active", "=failed"), "1-abcdef01"), false, "already over");
  assert.equal(isRunningRun("ActiveState=inactive\nDescription=\n", "1-abcdef01"), false, "not loaded");
});

test("parseArgs: refuses path-like keymaps, bad waits and unknown fields", () => {
  for (const keymap of ["../x", "a/b", "", ".hidden", "-x", "a b", 7]) {
    assert.throws(() => parseArgs({ keymap, sha256: SHA }), /keymap must be/, String(keymap));
  }
  for (const wait_s of [0, 9, MAX_WAIT_S + 1, 1.5, "60"]) assert.throws(() => parseArgs({ wait_s, sha256: SHA }), /wait_s/);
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
  const linkedDir = join(dir, "linked-build");   // a symlinked parent, as a session could make .build
  symlinkSync(dir, linkedDir);
  assert.throws(() => readHex(join(linkedDir, "real.hex")), /goes through a symlink/);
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
  for (const want of ["NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=read-only",
    `RuntimeMaxSec=${240 + RUN_SLACK_S}`, `TimeoutStopSec=${STOP_TIMEOUT_S}`,
    "Description=flash-broker: flash the Corne, run 1-abcdef01"]) {
    assert.ok(props.includes(want), want);
  }
  const cmd = argv.slice(at + 1);
  assert.equal(cmd[0], "/run/current-system/sw/bin/env");
  assert.equal(cmd[1], "-i");
  assert.ok(cmd.includes(`HEX=${dir}/firmware.hex`));
  assert.ok(cmd.includes("WAIT_S=120"));
  assert.match(cmd[cmd.length - 1]!, /\/mcps\/flash-broker\/flash-halves\.sh$/);
});

test("MAX_WAIT_S: a unit's whole life fits inside the watcher's deadline, and its writes fit inside the slack", () => {
  // flash-halves.sh's per-half write: 0.7 s for udev plus avrdude's timeout,
  // which can begin just before that half's wait runs out.
  const halves = readFileSync(HALVES, "utf8");
  const avrdudeS = Number(/timeout (\d+) avrdude/.exec(halves)?.[1]);
  const udevS = Number(/sleep ([\d.]+)\s+# let udev/.exec(halves)?.[1]);
  const betweenS = Number(/LEFT \]; then sleep (\d+); snapshot/.exec(halves)?.[1]);
  assert.ok(avrdudeS > 0 && udevS > 0 && betweenS > 0, "flash-halves.sh timings not found");
  assert.ok(2 * (udevS + avrdudeS) + betweenS < RUN_SLACK_S, `writes need more than RUN_SLACK_S=${RUN_SLACK_S}`);
  assert.ok(STOP_TIMEOUT_S > avrdudeS + udevS, "a stop must outlast one write, so the TERM trap still prints ❌");
  const life = 2 * MAX_WAIT_S + RUN_SLACK_S + STOP_TIMEOUT_S;
  assert.ok(life < WATCH_DEADLINE_S, `unit can live ${life}s, watcher gives up at ${WATCH_DEADLINE_S}s`);
  assert.ok(WATCH_DEADLINE_S < 1800, "the watcher must end inside Monitor's 30 min cap");
});

test("writeFresh: a short write (file size limit) fails instead of leaving a truncated copy", () => {
  const out = join(dir, "short.hex");
  const prog = `process.on("SIGXFSZ", () => {}); const { writeFresh } = await import(${JSON.stringify(SERVER)});
try { writeFresh(${JSON.stringify(out)}, "x".repeat(4096)); console.log("wrote"); } catch (e) { console.log("threw", e.code ?? e.message); }`;
  const done = spawnSync("bash", ["-c", 'ulimit -f 1; exec "$0" --input-type=module -e "$1"', process.execPath, prog], { encoding: "utf8", timeout: 20_000 });
  assert.match(done.stdout, /^threw /, done.stdout + done.stderr);
});

/** Runs watch.mts on an events file another process fills, returns its stdout and how it ended. */
function watch(lines: string[]): { out: string[]; status: number | null } {
  const events = join(dir, `events-${Math.random()}.txt`);
  writeFileSync(events, lines.join("\n") + "\n");
  const done = spawnSync(process.execPath, [WATCH, events], { encoding: "utf8", timeout: 10_000 });
  return { out: done.stdout.trim().split("\n"), status: done.status };
}

test("watch.mts: stops after the final ✅ or ❌, not after the left half's ✅", () => {
  const left = "✅ Left flashed. 👉 Move cable to RIGHT half, press reset.";
  const ok = watch(["👉 Cable in LEFT half, press reset.", left, "✅ Flash complete. Cable back to left half.", "after"]);
  assert.equal(ok.status, 0);
  assert.deepEqual(ok.out.slice(1), [left, "✅ Flash complete. Cable back to left half."]);
  const bad = watch(["👉 Cable in LEFT half, press reset.", "❌ LEFT: no bootloader within 10s, stopped", "after"]);
  assert.equal(bad.status, 0);
  assert.equal(bad.out[bad.out.length - 1], "❌ LEFT: no bootloader within 10s, stopped");
});

/** A fake /dev and /sys/class/tty for flash-halves.sh, so tests never see a real board. */
function fakeTty(): { devDir: string; sysTty: string; plug: (name: string, id: string) => void } {
  const root = mkdtempSync(join(dir, "tty-"));
  const devDir = join(root, "dev");
  const sysTty = join(root, "sys-class-tty");
  mkdirSync(devDir);
  mkdirSync(sysTty);
  const plug = (name: string, id: string): void => {
    const [vid, pid] = id.split(":");
    const usb = join(root, "usb", name);
    mkdirSync(join(usb, `${name}:1.0`), { recursive: true });
    writeFileSync(join(usb, "idVendor"), `${vid}\n`);
    writeFileSync(join(usb, "idProduct"), `${pid}\n`);
    mkdirSync(join(sysTty, name));
    symlinkSync(join(usb, `${name}:1.0`), join(sysTty, name, "device"));
    writeFileSync(join(devDir, name), "");
  };
  return { devDir, sysTty, plug };
}

/** Starts flash-halves.sh on a fake tty tree. The avrdude stub records the port it was given and unplugs it, as a half leaving its bootloader. */
function flashHalves(waitS: string, tty = fakeTty()): { child: ReturnType<typeof spawn>; out: () => string[]; written: () => string[] } {
  const bin = mkdtempSync(join(dir, "bin-"));
  const written = join(bin, "written.txt");
  writeFileSync(join(bin, "avrdude"), `#!/usr/bin/env bash
while [ $# -gt 0 ]; do [ "$1" = -P ] && { echo "$2" >> ${JSON.stringify(written)}; rm -f "$2"; }; shift; done
`, { mode: 0o755 });
  const hex = join(dir, "fw.hex");
  writeFileSync(hex, GOOD);
  let buf = "";
  const child = spawn("bash", [HALVES], {
    env: { PATH: `${bin}:/run/current-system/sw/bin:/usr/bin:/bin`, HEX: hex, LOG: join(bin, "halves.log"), WAIT_S: waitS,
      TTY_DIR: tty.devDir, SYS_TTY: tty.sysTty },
    stdio: ["ignore", "pipe", "ignore"],
  });
  child.stdout!.on("data", (d: Buffer) => { buf += d.toString(); });
  const read = (): string[] => (existsSync(written) ? readFileSync(written, "utf8").trim().split("\n") : []);
  return { child, out: () => buf.trim().split("\n"), written: read };
}

function ended(child: ReturnType<typeof spawn>): Promise<number | null> {
  return new Promise((resolve) => child.on("exit", (code) => resolve(code)));
}

const until = async (cond: () => boolean, ms = 5000): Promise<void> => {
  for (const end = Date.now() + ms; !cond(); await new Promise((r) => setTimeout(r, 50))) {
    if (Date.now() > end) throw new Error("timed out");
  }
};

test("flash-halves.sh: no bootloader ends in exactly one ❌", async () => {
  const { child, out } = flashHalves("1");
  assert.equal(await ended(child), 1);
  const lines = out();
  assert.equal(lines[0], "👉 Cable in LEFT half, press reset.");
  assert.equal(lines.filter((l) => l.startsWith("❌")).length, 1);
  assert.match(lines[lines.length - 1]!, /^❌ LEFT: no bootloader within 1s/);
});

test("flash-halves.sh: a stop (SIGTERM) ends in exactly one ❌", async () => {
  const { child, out } = flashHalves("60");
  await new Promise((r) => setTimeout(r, 500));
  child.kill("SIGTERM");
  assert.equal(await ended(child), 143);
  const lines = out();
  assert.equal(lines.filter((l) => l.startsWith("❌")).length, 1);
  assert.match(lines[lines.length - 1]!, /^❌ flash stopped \(exit 143\)/);
});

test("flash-halves.sh: never writes a port that was there before the prompt, or one that is not a Caterina bootloader", async () => {
  const tty = fakeTty();
  tty.plug("ttyACM0", "2341:0036");   // a bootloader already up before the prompt: not this reset's
  const { child, written } = flashHalves("2", tty);
  await new Promise((r) => setTimeout(r, 400));
  tty.plug("ttyACM1", "0403:6001");   // appears after the prompt, but an FTDI serial adapter
  assert.equal(await ended(child), 1);
  assert.deepEqual(written(), []);
});

test("flash-halves.sh: writes the Caterina port that appears after each prompt", async () => {
  const tty = fakeTty();
  tty.plug("ttyACM0", "0403:6001");   // an unrelated device stays plugged in throughout
  const { child, out, written } = flashHalves("20", tty);
  await until(() => out()[0] === "👉 Cable in LEFT half, press reset.");
  tty.plug("ttyACM1", "1b4f:9205");
  await until(() => out().some((l) => l.startsWith("✅ Left flashed.")));
  tty.plug("ttyACM2", "1b4f:9205");
  assert.equal(await ended(child), 0);
  assert.deepEqual(written(), [join(tty.devDir, "ttyACM1"), join(tty.devDir, "ttyACM2")]);
  assert.equal(out()[out().length - 1], "✅ Flash complete. Cable back to left half.");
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
