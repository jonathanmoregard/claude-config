// node --test tests/ts/flash-broker.test.mts
//
// runtime/mcps/flash-broker/server.mts: what the session may hand the broker
// (keymap, wait), what it accepts as firmware, and the unit it starts. The
// flash itself needs the keyboard and a press on reset; the agent e2e covers
// the session side, not this file.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import {
  APP_FLASH_BYTES, checkBuild, checkIntelHex, FlashArgs, MAX_WAIT_S, pathsFor, readHex, RUN_SLACK_S, runPathsFor, startArgv,
  STOP_TIMEOUT_S, watchCommand,
} from "../../runtime/mcps/flash-broker/server.mts";
import { WATCH_DEADLINE_S } from "../../runtime/skills/flashing-corne/watch.mts";
import { connect, connectWith, textOf } from "./_lib/mcp.mts";

const SERVER = join(import.meta.dirname, "../../runtime/mcps/flash-broker/server.mts");
const HALVES = join(import.meta.dirname, "../../runtime/mcps/flash-broker/flash-halves.sh");
const WATCH = join(import.meta.dirname, "../../runtime/skills/flashing-corne/watch.mts");
// flash-halves.sh takes flock(1) from PATH; the lease stands in for the Monitor's.
const FLOCK = ["/run/current-system/sw/bin/flock", "/usr/bin/flock", "/bin/flock"].find((p) => existsSync(p));
const halves = { skip: FLOCK === undefined ? "no flock(1) on this host" : false };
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

const args = (raw: object): unknown => FlashArgs.parse(raw);
const refused = (raw: object): boolean => !FlashArgs.safeParse(raw).success;

test("FlashArgs: defaults, and a valid keymap, wait and sha256", () => {
  assert.deepEqual(args({ sha256: SHA }), { keymap: "hands-down-se", wait_s: 600, sha256: SHA });
  assert.deepEqual(args({ keymap: "via_2", wait_s: 30, sha256: SHA.toUpperCase() }), { keymap: "via_2", wait_s: 30, sha256: SHA });
});

test("FlashArgs: the sha256 of the compiled hex is required", () => {
  for (const sha256 of [undefined, "", "ab", SHA + "0", "zz".repeat(32), 7]) {
    assert.ok(refused(sha256 === undefined ? {} : { sha256 }), String(sha256));
  }
});

test("checkBuild: accepts the bytes that were hashed, refuses any others", () => {
  const sha = createHash("sha256").update(GOOD).digest("hex");
  checkBuild(GOOD, sha, "x.hex");
  assert.throws(() => checkBuild(GOOD.replace("0C94", "0C95"), sha, "x.hex"), (e: Error) =>
    /does not have the sha256 given/.test(e.message) && !/[0-9a-f]{64}/.test(e.message));
});

test("FlashArgs: refuses path-like keymaps, bad waits and unknown fields", () => {
  for (const keymap of ["../x", "a/b", "", ".hidden", "-x", "a b", "x".repeat(49), 7]) {
    assert.ok(refused({ keymap, sha256: SHA }), String(keymap));
  }
  for (const wait_s of [0, 9, MAX_WAIT_S + 1, 1.5, "60"]) assert.ok(refused({ wait_s, sha256: SHA }), String(wait_s));
  assert.ok(refused({ argv: ["sh"], sha256: SHA }));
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

test("readHex: reads a regular file, refuses symlinks, directories and missing files, saying nothing about what a symlink reaches", () => {
  const real = join(dir, "real.hex");
  writeFileSync(real, GOOD);
  assert.equal(readHex(real), GOOD);
  const link = join(dir, "link.hex");
  symlinkSync(real, link);
  const hidden = mkdtempSync(join(dir, "hidden-"));   // stands in for a place the sandbox can't read
  writeFileSync(join(hidden, "there.hex"), GOOD);
  writeFileSync(join(hidden, "locked.hex"), GOOD, { mode: 0 });
  writeFileSync(join(hidden, "afile"), "x");
  const linkedDir = join(dir, "linked-build");   // a symlinked parent, as a session could make .build
  symlinkSync(hidden, linkedDir);
  // Missing, a symlink, and through a symlinked parent: present, unreadable, absent, or a file used as a dir.
  const paths = [join(dir, "missing.hex"), link, ...["there.hex", "locked.hex", "absent.hex", "afile/x.hex"].map((f) => join(linkedDir, f))];
  for (const p of paths) {
    assert.throws(() => readHex(p), { message: `no compiled hex at ${p} reached through no symlink: compile the keymap first` });
  }
  assert.throws(() => readHex(dir), /not a regular file/);
});

test("startArgv: fixed script, the run's own files, hardened, nothing from the session but the wait", () => {
  const p = pathsFor("/home/u");
  const run = runPathsFor(p.stateDir, "1-abcdef01");
  const argv = startArgv("/home/u", run, 120, "u");
  const at = argv.indexOf("--");
  const props = argv.slice(0, at).filter((_, i, a) => a[i - 1] === "-p");
  const dir = "/home/u/.local/state/flash-broker/run-1-abcdef01";
  assert.ok(props.includes(`StandardOutput=append:${dir}/events.txt`));
  assert.ok(props.includes(`ReadWritePaths=${dir}`));
  for (const want of ["NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=read-only",
    `RuntimeMaxSec=${240 + RUN_SLACK_S}`, `TimeoutStopSec=${STOP_TIMEOUT_S}`]) {
    assert.ok(props.includes(want), want);
  }
  const cmd = argv.slice(at + 1);
  assert.equal(cmd[0], "/run/current-system/sw/bin/env");
  assert.equal(cmd[1], "-i");
  assert.ok(cmd.includes(`HEX=${dir}/firmware.hex`));
  assert.ok(cmd.includes("WAIT_S=120"));
  assert.ok(cmd.includes(`BUDGET_S=${240 + RUN_SLACK_S}`), "the worker knows when systemd will stop it");
  assert.ok(cmd.includes(`EVENTS=${dir}/events.txt`), "the worker checks its lease on the events file");
  assert.match(cmd[cmd.length - 1]!, /\/mcps\/flash-broker\/flash-halves\.sh$/);
  // The whole argv, so an added property or a changed worker environment shows.
  assert.deepEqual(argv.slice(0, -1), [
    "--user", "--no-block", "--collect", "--unit=claude-flash-corne", "--expand-environment=no",
    "-p", "Type=exec", "-p", "RuntimeMaxSec=360", "-p", "TimeoutStopSec=45",
    "-p", "Description=flash-broker: flash the Corne",
    "-p", `StandardOutput=append:${dir}/events.txt`, "-p", `StandardError=append:${dir}/flash.log`,
    "-p", "NoNewPrivileges=yes", "-p", "ProtectSystem=strict", "-p", "ProtectHome=read-only", "-p", `ReadWritePaths=${dir}`,
    "--", "/run/current-system/sw/bin/env", "-i", "HOME=/home/u", "USER=u", "LANG=C.UTF-8",
    "PATH=/etc/profiles/per-user/u/bin:/run/current-system/sw/bin",
    `HEX=${dir}/firmware.hex`, `LOG=${dir}/flash.log`, `EVENTS=${dir}/events.txt`, "WAIT_S=120", "BUDGET_S=360",
    "/run/current-system/sw/bin/bash",
  ]);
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
  const writeS = Number(/^WRITE_S=(\d+)/m.exec(halves)?.[1]);
  assert.ok(writeS > avrdudeS, "the gate must keep a whole avrdude run's time before the unit's time limit");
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
function fakeTty(): { devDir: string; sysTty: string; plug: (name: string, id: string) => void; unplug: (name: string) => void } {
  const root = mkdtempSync(join(dir, "tty-"));
  const devDir = join(root, "dev");
  const sysTty = join(root, "sys-class-tty");
  mkdirSync(devDir);
  mkdirSync(sysTty);
  let devnum = 0;   // as the kernel does, every enumeration gets a new device number
  const plug = (name: string, id: string): void => {
    const [vid, pid] = id.split(":");
    const usb = join(root, "usb", `1-${++devnum}`);
    mkdirSync(join(usb, `${name}:1.0`), { recursive: true });
    writeFileSync(join(usb, "idVendor"), `${vid}\n`);
    writeFileSync(join(usb, "idProduct"), `${pid}\n`);
    writeFileSync(join(usb, "busnum"), "1\n");
    writeFileSync(join(usb, "devnum"), `${devnum}\n`);
    mkdirSync(join(sysTty, name));
    symlinkSync(join(usb, `${name}:1.0`), join(sysTty, name, "device"));
    writeFileSync(join(devDir, name), "");
  };
  const unplug = (name: string): void => {
    rmSync(join(devDir, name), { force: true });
    rmSync(join(sysTty, name), { recursive: true, force: true });
  };
  return { devDir, sysTty, plug, unplug };
}

type Halves = { child: ReturnType<typeof spawn>; out: () => string[]; written: () => string[]; unwatch: () => void; events: string };

/**
 * Starts flash-halves.sh on a fake tty tree. The avrdude stub records the port it was given and unplugs it, as a
 * half leaving its bootloader. Unless watched is false, a watcher holds the events file's shared lock, as the
 * broker's Monitor command does; unwatch() drops it.
 */
function flashHalves(waitS: string, tty = fakeTty(), watched = true, budgetS = "3600"): Halves {
  const bin = mkdtempSync(join(dir, "bin-"));
  const events = join(bin, "events.txt");
  writeFileSync(events, "");
  const lease = watched ? spawn(FLOCK!, ["-o", "-s", events, "sleep", "120"], { stdio: "ignore" }) : undefined;
  const unwatch = (): void => { lease?.kill("SIGKILL"); };
  const written = join(bin, "written.txt");
  writeFileSync(join(bin, "avrdude"), `#!/usr/bin/env bash
while [ $# -gt 0 ]; do [ "$1" = -P ] && { echo "$2" >> ${JSON.stringify(written)}; rm -f "$2"; }; shift; done
`, { mode: 0o755 });
  const hex = join(dir, "fw.hex");
  writeFileSync(hex, GOOD);
  let buf = "";
  const child = spawn("bash", [HALVES], {
    env: { PATH: `${bin}:/run/current-system/sw/bin:/usr/bin:/bin`, HEX: hex, LOG: join(bin, "halves.log"), WAIT_S: waitS, BUDGET_S: budgetS,
      EVENTS: events, TTY_DIR: tty.devDir, SYS_TTY: tty.sysTty, ATTACH_GRACE_S: "2", LOSS_GRACE_S: "1" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  child.stdout!.on("data", (d: Buffer) => { buf += d.toString(); });
  child.on("exit", unwatch);
  const read = (): string[] => (existsSync(written) ? readFileSync(written, "utf8").trim().split("\n") : []);
  return { child, out: () => buf.trim().split("\n"), written: read, unwatch, events };
}

function ended(child: ReturnType<typeof spawn>): Promise<number | null> {
  return new Promise((resolve) => child.on("exit", (code) => resolve(code)));
}

const until = async (cond: () => boolean, ms = 5000): Promise<void> => {
  for (const end = Date.now() + ms; !cond(); await new Promise((r) => setTimeout(r, 50))) {
    if (Date.now() > end) throw new Error("timed out");
  }
};

test("flash-halves.sh: no bootloader ends in exactly one ❌", halves, async () => {
  const { child, out } = flashHalves("1");
  assert.equal(await ended(child), 1);
  const lines = out();
  assert.equal(lines[0], "👉 Cable in LEFT half, press reset.");
  assert.equal(lines.filter((l) => l.startsWith("❌")).length, 1);
  assert.match(lines[lines.length - 1]!, /^❌ LEFT: no bootloader within 1s/);
});

test("flash-halves.sh: a stop (SIGTERM) ends in exactly one ❌", halves, async () => {
  const { child, out } = flashHalves("60");
  await new Promise((r) => setTimeout(r, 500));
  child.kill("SIGTERM");
  assert.equal(await ended(child), 143);
  const lines = out();
  assert.equal(lines.filter((l) => l.startsWith("❌")).length, 1);
  assert.match(lines[lines.length - 1]!, /^❌ flash stopped \(exit 143\)/);
});

test("flash-halves.sh: never writes a port that was there before the prompt, or one that is not a Caterina bootloader", halves, async () => {
  const tty = fakeTty();
  tty.plug("ttyACM0", "2341:0036");   // a bootloader already up before the prompt: not this reset's
  const { child, out, written } = flashHalves("2", tty);
  await new Promise((r) => setTimeout(r, 400));
  tty.plug("ttyACM1", "0403:6001");   // appears after the prompt, but an FTDI serial adapter
  assert.equal(await ended(child), 1);
  assert.deepEqual(written(), []);
  // The user hears about the skipped new port at once, not only at the timeout; the stale one is not announced.
  assert.deepEqual(out().filter((l) => l.startsWith("👉 Skipped")),
    ["👉 Skipped ttyACM1: USB id 0403:6001 isn't a Corne bootloader. Press reset on the LEFT half."]);
});

test("flash-halves.sh: a watcher lost while the port settles gets no write", halves, async () => {
  const tty = fakeTty();
  const { child, out, written, unwatch } = flashHalves("30", tty);
  await until(() => out()[0] === "👉 Cable in LEFT half, press reset.");
  tty.plug("ttyACM0", "1b4f:9205");
  await new Promise((r) => setTimeout(r, 300));   // seen and leased, now inside the 0.7 s udev wait
  unwatch();
  assert.equal(await ended(child), 1);
  assert.deepEqual(written(), []);
  assert.match(out()[out().length - 1]!, /^❌ nobody is following this flash, stopped/);
});

test("flash-halves.sh: writes the Caterina port that appears after each prompt", halves, async () => {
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

test("flash-halves.sh: with nobody following, never writes, and ends itself after the attach grace", halves, async () => {
  const tty = fakeTty();
  const { child, out, written } = flashHalves("30", tty, false);
  await until(() => out()[0] === "👉 Cable in LEFT half, press reset.");
  tty.plug("ttyACM0", "1b4f:9205");   // the user resets, but no Monitor follows the run
  assert.equal(await ended(child), 1);
  assert.deepEqual(written(), []);
  assert.match(out()[out().length - 1]!, /^❌ nobody is following this flash, stopped/);
});

test("flash-halves.sh: a lease check that errors is not taken for a watcher", halves, async () => {
  const tty = fakeTty();
  const h = flashHalves("30", tty);
  await until(() => h.out()[0] === "👉 Cable in LEFT half, press reset.");
  chmodSync(h.events, 0);   // flock can no longer open the lease file (the watcher keeps its lock)
  tty.plug("ttyACM0", "1b4f:9205");
  assert.equal(await ended(h.child), 1);
  assert.deepEqual(h.written(), []);
  assert.match(h.out()[h.out().length - 1]!, /^❌ can't check who follows this flash/);
});

test("flash-halves.sh: a lost watcher (stopped Monitor) ends the run before the next write", halves, async () => {
  const tty = fakeTty();
  const { child, out, written, unwatch } = flashHalves("30", tty);
  await until(() => out()[0] === "👉 Cable in LEFT half, press reset.");
  tty.plug("ttyACM0", "1b4f:9205");
  await until(() => out().some((l) => l.startsWith("✅ Left flashed.")));
  unwatch();
  tty.plug("ttyACM1", "1b4f:9205");   // the right half's reset arrives after the Monitor is gone
  assert.equal(await ended(child), 1);
  assert.deepEqual(written(), [join(tty.devDir, "ttyACM0")]);
  assert.match(out()[out().length - 1]!, /^❌ nobody is following this flash, stopped/);
});

test("flash-halves.sh: a port given to another device during the udev wait is not written, and is judged afresh", halves, async () => {
  const tty = fakeTty();
  const { child, out, written } = flashHalves("3", tty);
  await until(() => out()[0] === "👉 Cable in LEFT half, press reset.");
  tty.plug("ttyACM0", "1b4f:9205");
  await new Promise((r) => setTimeout(r, 400));   // chosen, now inside the 0.7 s udev wait
  tty.unplug("ttyACM0");
  tty.plug("ttyACM0", "0403:6001");               // an FTDI adapter takes the same name
  assert.equal(await ended(child), 1);
  assert.deepEqual(written(), []);
  assert.ok(out().includes("👉 Skipped ttyACM0: USB id 0403:6001 isn't a Corne bootloader. Press reset on the LEFT half."));
});

test("flash-halves.sh: a new bootloader under the same name is written only after its own check", halves, async () => {
  const tty = fakeTty();
  const { child, out, written } = flashHalves("20", tty);
  await until(() => out()[0] === "👉 Cable in LEFT half, press reset.");
  tty.plug("ttyACM0", "1b4f:9205");
  await new Promise((r) => setTimeout(r, 400));
  tty.unplug("ttyACM0");
  tty.plug("ttyACM0", "2341:0036");               // a re-enumerated bootloader: a new instance
  await until(() => out().some((l) => l.startsWith("✅ Left flashed.")));
  tty.plug("ttyACM1", "1b4f:9205");
  assert.equal(await ended(child), 0);
  assert.deepEqual(written(), [join(tty.devDir, "ttyACM0"), join(tty.devDir, "ttyACM1")]);
});

test("flash-halves.sh: never starts a write that the unit's time limit could cut off", halves, async () => {
  const tty = fakeTty();
  const { child, out, written } = flashHalves("30", tty, true, "47");   // the unit stops at 47 s; a write needs 45
  await until(() => out()[0] === "👉 Cable in LEFT half, press reset.");
  await new Promise((r) => setTimeout(r, 2200));
  tty.plug("ttyACM0", "1b4f:9205");
  assert.equal(await ended(child), 1);
  assert.deepEqual(written(), []);
  assert.match(out()[out().length - 1]!, /^❌ LEFT: too little time left to write/);
});

test("watchCommand: the Monitor line holds a shared lock on the events file for the watcher's whole life", () => {
  assert.equal(watchCommand("/n/node", "/w/watch.mts", "/s/run-1-abcdef01/events.txt"),
    "/run/current-system/sw/bin/flock -o -s /s/run-1-abcdef01/events.txt /n/node /w/watch.mts /s/run-1-abcdef01/events.txt");
});

/**
 * A home with a compiled hex, and fake systemctl / systemd-run that record
 * their argv. systemd-run also prints the unit's first prompt into the events
 * file, as flash-halves.sh does once the unit starts.
 */
function fakeHost(): { home: string; bin: string; calls: () => string[][] } {
  const home = mkdtempSync(join(dir, "home-"));
  const build = join(home, "Repos/qmk_firmware/.build");
  mkdirSync(build, { recursive: true });
  writeFileSync(join(build, "crkbd_rev1_via.hex"), GOOD);
  const bin = mkdtempSync(join(dir, "fakebin-"));
  const log = join(bin, "calls.txt");
  const record = `printf '%s\\n' "\${0##*/}" "$@" >> ${log}; echo END-OF-CALL >> ${log}`;
  writeFileSync(join(bin, "systemctl"), `#!/bin/sh\n${record}\n[ "$2" = show ] && echo ActiveState=inactive\nexit 0\n`, { mode: 0o755 });
  writeFileSync(join(bin, "systemd-run"),
    `#!/bin/sh\n${record}\nfor a; do case $a in StandardOutput=append:*) echo prompt >> "\${a#StandardOutput=append:}" ;; esac; done\n`,
    { mode: 0o755 });
  const calls = (): string[][] => existsSync(log)
    ? readFileSync(log, "utf8").split("END-OF-CALL\n").filter(Boolean).map((c) => c.trimEnd().split("\n"))
    : [];
  return { home, bin, calls };
}

test("over stdio: a real flash_corne copies the hex into its own run and starts the unit it reports", async () => {
  const host = fakeHost();
  const client = await connectWith(SERVER, { home: host.home, user: "u", bin: host.bin });
  try {
    const sha256 = createHash("sha256").update(GOOD).digest("hex");
    const res = await client.callTool({ name: "flash_corne", arguments: { keymap: "via", sha256, wait_s: 60 } });
    assert.equal(res.isError, undefined, textOf(res));
    const events = /^Events: (\S+)$/m.exec(textOf(res))?.[1];
    assert.ok(events, textOf(res));
    const runDir = dirname(events);
    assert.equal(readFileSync(join(runDir, "firmware.hex"), "utf8"), GOOD);
    const run = runPathsFor(pathsFor(host.home).stateDir, runDir.split("/run-")[1]!);
    const started = host.calls().find((c) => c[0] === "systemd-run");
    assert.deepEqual(started?.slice(1), startArgv(host.home, run, 60, "u"));
    assert.ok(textOf(res).includes(`Follow it with Monitor: /run/current-system/sw/bin/flock -o -s ${events} `), textOf(res));
  } finally {
    await client.close();
  }
});

test("over stdio: a hex with another hash is refused before anything starts", async () => {
  const host = fakeHost();
  const client = await connectWith(SERVER, { home: host.home, user: "u", bin: host.bin });
  try {
    const res = await client.callTool({ name: "flash_corne", arguments: { keymap: "via", sha256: SHA } });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /does not have the sha256 given/);
    assert.deepEqual(host.calls(), []);
    assert.equal(existsSync(pathsFor(host.home).stateDir), false);
  } finally {
    await client.close();
  }
});

test("server: started through a symlink (as ~/.claude/mcps), lists its one tool and refuses a path-like keymap", async () => {
  const link = join(dir, "server-link.mts");
  symlinkSync(SERVER, link);
  const client = await connect([link]);
  try {
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["flash_corne"]);
    const res = await client.callTool({ name: "flash_corne", arguments: { keymap: "../../etc", sha256: SHA } });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /keymap/);
  } finally {
    await client.close();
  }
});
