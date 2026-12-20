// node --test tests/ts/lib-run.test.mts
import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { run, start } from "../../runtime/mcps/lib/run.mts";

const node = process.execPath;

test("reports the exit code and both streams as written", async () => {
  const r = await run(node, ["-e", "process.stdout.write('out\\n'); process.stderr.write('err\\n'); process.exit(3)"]);
  assert.deepEqual(r, { exitCode: 3, signal: undefined, stdout: "out\n", stderr: "err\n", timedOut: false });
});

test("the child sees exactly the env it is given, nothing inherited", async () => {
  const r = await run(node, ["-e", "process.stdout.write(JSON.stringify(process.env))"], { env: { ONLY: "1" } });
  assert.deepEqual(JSON.parse(r.stdout), { ONLY: "1" });
});

test("input goes to the child's stdin; without it stdin is empty", async () => {
  const echo = ["-e", "process.stdin.pipe(process.stdout)"];
  assert.equal((await run(node, echo, { input: "hej åäö" })).stdout, "hej åäö");
  assert.equal((await run(node, echo)).stdout, "");
});

test("a child that outlives its timeout is killed and reported as timed out", async () => {
  const started = Date.now();
  const r = await run(node, ["-e", "setTimeout(() => {}, 60_000)"], { timeoutMs: 200 });
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, undefined);
  assert.ok(Date.now() - started < 10_000);
});

test("an aborted request kills the child", async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const r = await run(node, ["-e", "setTimeout(() => {}, 60_000)"], { signal: ac.signal });
  assert.equal(r.exitCode, undefined);
  assert.equal(r.signal, "SIGTERM");
});

test("a program that cannot be started rejects instead of reporting an exit", async () => {
  await assert.rejects(run("/nonexistent/prog", []), /nonexistent\/prog/);
});

test("output past the cap is cut and its writer stopped", async () => {
  const r = await run(node, ["-e", "process.stdout.write('x'.repeat(10_000)); setTimeout(() => {}, 60_000)"], { maxBuffer: 100 });
  assert.equal(r.stdout, "x".repeat(100));
  assert.equal(r.exitCode, undefined);
});

test("descriptors in fds are the child's fd 3 onwards", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lib-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fds = ["a", "b"].map((n) => openSync(join(dir, n), "w"));
  try {
    const r = await run(node, ["-e", "require('fs').writeSync(3, 'three'); require('fs').writeSync(4, 'four')"], { fds });
    assert.equal(r.exitCode, 0, r.stderr);
  } finally {
    fds.forEach((fd) => closeSync(fd));
  }
  assert.deepEqual(["a", "b"].map((n) => readFileSync(join(dir, n), "utf8")), ["three", "four"]);
});

test("all is stdout and stderr in the order written, only when asked for", async () => {
  const script = "process.stdout.write('1'); setTimeout(() => { process.stderr.write('2'); setTimeout(() => process.stdout.write('3'), 50); }, 50)";
  const r = await run(node, ["-e", script], { all: true });
  assert.equal(r.all, "123");
  assert.equal("all" in (await run(node, ["-e", "1"])), false);
});

test("start gives the pid of a detached child that leads its own process group", async () => {
  const child = start(node, ["-e", "setTimeout(() => {}, 60_000)"], { detached: true });
  assert.ok(child.pid !== undefined);
  process.kill(-child.pid, "SIGTERM");
  const r = await child.result;
  assert.equal(r.signal, "SIGTERM");
});

test("start of a program that cannot be started has no pid, and its result rejects", async () => {
  const child = start("/nonexistent/prog", []);
  assert.equal(child.pid, undefined);
  await assert.rejects(child.result, /nonexistent\/prog/);
});
