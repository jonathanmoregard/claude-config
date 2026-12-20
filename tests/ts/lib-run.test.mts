// node --test tests/ts/lib-run.test.mts
import assert from "node:assert/strict";
import { test } from "node:test";

import { run } from "../../runtime/mcps/lib/run.mts";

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
