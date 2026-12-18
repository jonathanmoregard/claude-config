// node --test tests/ts/egress-guard-limiter.test.mts
//
// The TypeScript floor-cadence limiter behind the egress-guard MCP server.
// Ported from tests/test_egress_limiter.py, tests/test_declaration_preflight.py
// and the limiter cases of tests/test_fail_open_paths.py, which keep testing
// the Python limiter the egress-sink proxy still runs. Both share one state
// directory and one flock per resource, so the cases that pin that contract
// (file shapes Python writes, a flock held by another program) live here too.
//
// No network. Cadence uses a fake clock; cross-process cases use real
// subprocesses against a temp state dir.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import {
  BudgetExhausted,
  CooldownActive,
  EgressGuard,
  EgressGuardError,
  FLOCK,
  InvalidArgument,
  PolicyError,
  PreflightRequired,
  Undeclared,
  WaitTooLong,
} from "../../runtime/mcps/egress-guard/limiter.mts";

const RESOURCE = "forum.example.test";
const CHILD = new URL("./fixtures/egress-guard-child.mts", import.meta.url).pathname;
const LIMITER_SRC = new URL("../../runtime/mcps/egress-guard/limiter.mts", import.meta.url);

class FakeClock {
  now = 1_000_000;
  slept: number[] = [];
  time = (): number => this.now;
  sleep = async (s: number): Promise<void> => {
    if (s <= 0) return;
    this.slept.push(s);
    this.now += s;
  };
}

// Permissive-by-default test policy: floors and budgets are set per test so
// that an unrelated limit never masks the behaviour under test.
const TEST_DEFAULTS = {
  min_interval_s: 0.1,
  window_s: 3600.0,
  max_requests: 100000,
  max_cost: 1e9,
  max_wait_s: 3600.0,
  block_cooldown_s: 86400.0,
};

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Env { state: string; dir: string; policy: (defaults?: object, resources?: object) => string }

function env(): Env {
  const dir = mkdtempSync(join(tmpdir(), "egress-limiter-"));
  dirs.push(dir);
  const state = join(dir, "state");
  mkdirSync(state);
  return {
    state,
    dir,
    policy: (defaults = {}, resources = {}) => {
      const path = join(dir, "policy.json");
      writeFileSync(path, JSON.stringify({ defaults: { ...TEST_DEFAULTS, ...defaults }, resources }, null, 2));
      return path;
    },
  };
}

function guard(e: Env, policyPath: string, clock?: FakeClock): EgressGuard {
  return clock
    ? new EgressGuard({ stateDir: e.state, policyPath, timeFn: clock.time, sleepFn: clock.sleep })
    : new EgressGuard({ stateDir: e.state, policyPath });
}

function approx(actual: number, expected: number, msg?: string): void {
  assert.ok(Math.abs(actual - expected) <= Math.max(1e-12, 1e-6 * Math.abs(expected)), msg ?? `${actual} != approx ${expected}`);
}

function gaps(times: number[]): number[] {
  return times.slice(1).map((t, i) => Math.round((t - (times[i] as number)) * 1e6) / 1e6);
}

async function rejects<E extends Error>(p: Promise<unknown>, cls: new (...a: never[]) => E): Promise<E> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof cls, `expected ${cls.name}, got ${String(err)}`);
    return err;
  }
  assert.fail(`expected ${cls.name}, nothing was thrown`);
}

function poisonState(g: EgressGuard, resource: string, text: (raw: string) => string): void {
  const path = g.statePath(resource);
  writeFileSync(path, text(readFileSync(path, "utf8")));
}

// ---------------------------------------------------------------------------
// 1. The confirmed live bug
// ---------------------------------------------------------------------------

test("prototype caller-delay algorithm reproduces the incident", async () => {
  // Characterization of the prototype's `Client._throttle`: it waits the
  // CALLER'S delay since any other process's timestamp, then re-stamps.
  const clock = new FakeClock();
  let last = 0;
  const stamps: number[] = [];
  for (let i = 0; i < 8; i++) {
    const delay = i % 2 === 0 ? 5.0 : 0.4;
    const wait = delay - (clock.time() - last);
    if (wait > 0) await clock.sleep(wait);
    last = clock.time();
    stamps.push(clock.time());
  }
  const observed = gaps(stamps);
  approx(Math.min(...observed), 0.4);
  assert.ok(stamps[stamps.length - 1]! - stamps[0]! < (5.0 * (stamps.length - 1)) / 2);
});

test("mixed-delay floor never collapses to the caller's delay", async () => {
  const e = env();
  const clock = new FakeClock();
  const policy = e.policy({ min_interval_s: 0.1 });
  const slow = guard(e, policy, clock);
  const fast = guard(e, policy, clock);
  await slow.declare(RESOURCE, 5.0);
  const stamps: number[] = [];
  for (let i = 0; i < 8; i++) {
    const g = i % 2 === 0 ? slow : fast;
    stamps.push((await g.acquire(RESOURCE, 1, i % 2 === 0 ? 5.0 : 0.4)).granted_at);
  }
  for (const g of gaps(stamps)) approx(g, 5.0);
});

test("a fast client cannot lower a floor declared earlier", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.1 }), new FakeClock());
  await g.declare(RESOURCE, 5.0);
  approx(await g.declare(RESOURCE, 0.4), 5.0);
  approx(g.status(RESOURCE).floor_s, 5.0);
  await g.acquire(RESOURCE, 1, 0.4);
  approx(g.status(RESOURCE).floor_s, 5.0);
});

test("a slower declaration raises the floor for everyone", async () => {
  const e = env();
  const clock = new FakeClock();
  const policy = e.policy({ min_interval_s: 0.1 });
  const fast = guard(e, policy, clock);
  const careful = guard(e, policy, clock);
  await fast.acquire(RESOURCE, 1, 0.4);
  await careful.declare(RESOURCE, 30.0);
  const before = clock.now;
  await fast.acquire(RESOURCE, 1, 0.4);
  approx(clock.now - before, 30.0);
});

test("the policy minimum is a hard lower bound", async () => {
  const e = env();
  const clock = new FakeClock();
  const g = guard(e, e.policy({}, { [RESOURCE]: { min_interval_s: 10.0 } }), clock);
  approx(await g.declare(RESOURCE, 0.1), 10.0);
  await g.acquire(RESOURCE, 1, 0.1);
  const before = clock.now;
  await g.acquire(RESOURCE, 1, 0.1);
  approx(clock.now - before, 10.0);
});

// ---------------------------------------------------------------------------
// 2. Arbitrary resources: auto-registration + policy overrides
// ---------------------------------------------------------------------------

test("an unknown resource auto-registers with the conservative default", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 7.5, max_requests: 3 }), new FakeClock());
  let st = g.status("never-seen-before.example");
  assert.equal(st.registered, false);
  approx(st.floor_s, 7.5);
  await g.acquire("never-seen-before.example");
  st = g.status("never-seen-before.example");
  assert.equal(st.registered, true);
  approx(st.floor_s, 7.5);
  assert.equal(st.max_requests, 3);
});

test("a per-resource policy override applies", () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 5.0, max_requests: 10 }, { [RESOURCE]: { min_interval_s: 2.0, max_requests: 999 } }), new FakeClock());
  approx(g.status(RESOURCE).floor_s, 2.0);
  assert.equal(g.status(RESOURCE).max_requests, 999);
  approx(g.status("other.example").floor_s, 5.0);
  assert.equal(g.status("other.example").max_requests, 10);
});

test("a resource named like an Object.prototype member reads no override", () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 5.0 }), new FakeClock());
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) approx(g.status(name).floor_s, 5.0, name);
});

test("a __proto__ key in the policy is an ordinary override, not a prototype", () => {
  const e = env();
  const path = join(e.dir, "proto.json");
  writeFileSync(path, '{"defaults": {"__proto__": {"min_interval_s": 0}, "min_interval_s": 6}, "resources": {}}');
  approx(guard(e, path, new FakeClock()).status(RESOURCE).floor_s, 6.0);
});

test("the policy file is re-read, so edits take effect", () => {
  const e = env();
  const policy = e.policy({ min_interval_s: 1.0 });
  const g = guard(e, policy, new FakeClock());
  approx(g.status("edit.example").floor_s, 1.0);
  const doc = JSON.parse(readFileSync(policy, "utf8")) as { resources: Record<string, object> };
  doc.resources["edit.example"] = { min_interval_s: 42.0 };
  writeFileSync(policy, JSON.stringify(doc));
  approx(g.status("edit.example").floor_s, 42.0);
});

test("a malformed policy file fails closed", async () => {
  const e = env();
  const bad = join(e.dir, "bad-policy.json");
  writeFileSync(bad, "{ this is not json");
  const err = await rejects(guard(e, bad, new FakeClock()).acquire(RESOURCE), PolicyError);
  assert.match(err.message, /is unreadable .* Refusing all egress until it parses\./);
});

test("a policy that is not valid UTF-8 fails closed", async () => {
  const e = env();
  const bad = join(e.dir, "latin1.json");
  writeFileSync(bad, Buffer.concat([Buffer.from('{"_README": ["'), Buffer.from([0xe9]), Buffer.from('"], "defaults": {}, "resources": {}}')]));
  await rejects(guard(e, bad, new FakeClock()).acquire(RESOURCE), PolicyError);
});

test("a policy whose defaults or resources is not an object fails closed", async () => {
  const e = env();
  const bad = join(e.dir, "shape.json");
  for (const doc of ['[1]', '{"defaults": "fast"}', '{"resources": [1]}', `{"resources": {"${RESOURCE}": 3}}`]) {
    writeFileSync(bad, doc);
    await rejects(guard(e, bad, new FakeClock()).acquire(RESOURCE), PolicyError);
  }
});

test("a missing policy file uses the built-in conservative defaults", () => {
  const e = env();
  const st = guard(e, join(e.dir, "no-such-policy.json"), new FakeClock()).status(RESOURCE);
  assert.ok(st.floor_s >= 5.0);
  assert.ok(st.max_requests <= 1000);
});

// ---------------------------------------------------------------------------
// 3. Cooldown: refuse, never sleep
// ---------------------------------------------------------------------------

test("a cooldown refuses with time remaining", async () => {
  const e = env();
  const clock = new FakeClock();
  const g = guard(e, e.policy(), clock);
  await g.recordBlock(RESOURCE, "cloudflare challenge", 900.0);
  clock.now += 300.0;
  const err = await rejects(g.acquire(RESOURCE), CooldownActive);
  assert.equal(err.resource, RESOURCE);
  approx(err.remaining_s, 600.0);
  assert.equal(
    err.message,
    `${RESOURCE}: cooldown active, 600s remaining (until epoch 1000900) — reason: cloudflare challenge. `
      + "Do not retry sooner, do not change identity, do not route around it. Schedule the retry for after the cooldown.",
  );
});

test("a cooldown refusal does not sleep", async () => {
  const e = env();
  const clock = new FakeClock();
  const g = guard(e, e.policy(), clock);
  await g.recordBlock(RESOURCE, "blocked", 900.0);
  const before = clock.now;
  await rejects(g.acquire(RESOURCE), CooldownActive);
  assert.deepEqual(clock.slept, []);
  assert.equal(clock.now, before);
});

test("a cooldown expires and then grants", async () => {
  const e = env();
  const clock = new FakeClock();
  const g = guard(e, e.policy(), clock);
  await g.recordBlock(RESOURCE, "blocked", 60.0);
  clock.now += 61.0;
  assert.equal((await g.acquire(RESOURCE)).resource, RESOURCE);
});

test("a cooldown only extends, never shortens", async () => {
  const e = env();
  const g = guard(e, e.policy(), new FakeClock());
  await g.recordBlock(RESOURCE, "first", 3600.0);
  await g.recordBlock(RESOURCE, "second", 5.0);
  approx((await rejects(g.acquire(RESOURCE), CooldownActive)).remaining_s, 3600.0);
});

test("a cooldown is visible to a separate guard instance", async () => {
  const e = env();
  const clock = new FakeClock();
  const policy = e.policy();
  await guard(e, policy, clock).recordBlock(RESOURCE, "blocked", 120.0);
  await rejects(guard(e, policy, clock).acquire(RESOURCE), CooldownActive);
});

test("record_block defaults to a next-day retry", async () => {
  const e = env();
  const g = guard(e, e.policy(), new FakeClock());
  await g.recordBlock(RESOURCE, "bot challenge");
  approx(g.status(RESOURCE).cooldown_remaining_s, 86400.0);
});

for (const bad of [NaN, Infinity, -Infinity, 0]) {
  test(`a cooldown of ${bad} is refused, and a real block still refuses afterwards`, async () => {
    const e = env();
    const g = guard(e, e.policy({ min_interval_s: 0.0 }));
    await rejects(g.recordBlock("host.test", "bot challenge", bad), InvalidArgument);
    await g.acquire("host.test");
    await g.recordBlock("host.test", "bot challenge", 3600);
    await rejects(g.acquire("host.test"), CooldownActive);
  });
}

test("an explicit cooldown is recorded even when the policy is malformed", async () => {
  const e = env();
  const bad = join(e.dir, "bad.json");
  writeFileSync(bad, "{oops");
  const g = guard(e, bad);
  const until = await g.recordBlock("host.test", "bot challenge", 3600);
  assert.ok(until > Date.now() / 1000 + 3500);
  await rejects(g.recordBlock("host.test", "bot challenge"), PolicyError);
});

// ---------------------------------------------------------------------------
// 4. Cost-weighted rolling-window budget: raise, never sleep, never warn
// ---------------------------------------------------------------------------

test("request budget exhaustion raises", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.0, max_requests: 3 }), new FakeClock());
  for (let i = 0; i < 3; i++) await g.acquire(RESOURCE, 1.0);
  const err = await rejects(g.acquire(RESOURCE, 1.0), BudgetExhausted);
  assert.equal(err.kind, "requests");
  assert.equal(err.limit, 3);
  assert.ok(err.retry_after_s > 0);
  assert.equal(
    err.message,
    `${RESOURCE}: requests budget exhausted — 4/3 in the last 3600s. Earliest capacity in 3600s. `
      + "Raise the ceiling by editing the egress policy file, not in code.",
  );
});

test("cost budget exhaustion raises", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.0, max_requests: 100000, max_cost: 100.0 }), new FakeClock());
  await g.acquire(RESOURCE, 100.0);
  const err = await rejects(g.acquire(RESOURCE, 1.0), BudgetExhausted);
  assert.equal(err.kind, "cost");
  approx(err.limit, 100.0);
});

test("budget exhaustion never sleeps", async () => {
  const e = env();
  const clock = new FakeClock();
  const g = guard(e, e.policy({ min_interval_s: 0.0, max_requests: 1 }), clock);
  await g.acquire(RESOURCE);
  clock.slept.length = 0;
  const before = clock.now;
  await rejects(g.acquire(RESOURCE), BudgetExhausted);
  assert.deepEqual(clock.slept, []);
  assert.equal(clock.now, before);
});

test("a single request over the cost ceiling is refused outright", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.0, max_cost: 50.0 }), new FakeClock());
  assert.equal((await rejects(g.acquire(RESOURCE, 100.0), BudgetExhausted)).kind, "cost");
});

test("cost weighting makes a big query debit proportionally", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.0, max_requests: 100000, max_cost: 100.0 }), new FakeClock());
  for (let i = 0; i < 100; i++) await g.acquire("small.example", 1.0);
  await rejects(g.acquire("small.example", 1.0), BudgetExhausted);
  await g.acquire("big.example", 100.0);
  await rejects(g.acquire("big.example", 1.0), BudgetExhausted);
});

test("the budget window rolls off", async () => {
  const e = env();
  const clock = new FakeClock();
  const g = guard(e, e.policy({ min_interval_s: 0.0, max_requests: 2, window_s: 60.0 }), clock);
  await g.acquire(RESOURCE);
  await g.acquire(RESOURCE);
  await rejects(g.acquire(RESOURCE), BudgetExhausted);
  clock.now += 61.0;
  await g.acquire(RESOURCE);
});

test("the budget is shared across guard instances", async () => {
  const e = env();
  const clock = new FakeClock();
  const policy = e.policy({ min_interval_s: 0.0, max_requests: 2 });
  const a = guard(e, policy, clock);
  await a.acquire(RESOURCE);
  await guard(e, policy, clock).acquire(RESOURCE);
  await rejects(a.acquire(RESOURCE), BudgetExhausted);
});

for (const bad of [NaN, Infinity, -Infinity]) {
  test(`a non-finite cost (${bad}) is refused and nothing is persisted`, async () => {
    const e = env();
    const g = guard(e, e.policy({ min_interval_s: 0.0, max_cost: 1.0 }));
    await rejects(g.acquire("host.test", bad), InvalidArgument);
    await g.acquire("host.test", 1.0);
    await rejects(g.acquire("host.test", 1.0), BudgetExhausted);
  });
}

test("a negative cost or interval is refused", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.0 }));
  assert.equal((await rejects(g.acquire("host.test", -1), InvalidArgument)).message, "cost must not be negative");
  await rejects(g.acquire("host.test", 1, -1), InvalidArgument);
  await rejects(g.acquire("host.test", 1, NaN), InvalidArgument);
  await rejects(g.declare("host.test", -1), InvalidArgument);
});

// ---------------------------------------------------------------------------
// 5. Policy values that would silently disable a limit
// ---------------------------------------------------------------------------

for (const field of ["window_s", "block_cooldown_s"]) {
  test(`a zero ${field} is refused`, async () => {
    const e = env();
    await rejects(guard(e, e.policy({ min_interval_s: 0.0, [field]: 0 })).acquire("host.test"), PolicyError);
  });
}

for (const [field, value] of [["preflight_after_requests", 0.5], ["max_requests", 10.5]] as const) {
  test(`a fractional count ${field}=${value} is refused`, async () => {
    const e = env();
    await rejects(guard(e, e.policy({ min_interval_s: 0.0, [field]: value })).acquire("host.test"), PolicyError);
  });
}

test("require_declaration must be a boolean", async () => {
  const e = env();
  await rejects(guard(e, e.policy({ min_interval_s: 0.0, require_declaration: "yes" })).acquire("host.test"), PolicyError);
});

test("a non-numeric, negative or boolean limit is refused", async () => {
  const e = env();
  for (const value of ["5", -1, true, null]) {
    const err = await rejects(guard(e, e.policy({ max_wait_s: value })).acquire("host.test"), PolicyError);
    assert.match(err.message, /'host\.test'\.max_wait_s must (be a number|not be negative)/);
  }
});

test("a non-finite policy value fails closed", async () => {
  // Python's json.load parses the bare token NaN; a NaN limit is an absent limit.
  const e = env();
  const path = join(e.dir, "policy.json");
  writeFileSync(path, '{"defaults": {"min_interval_s": NaN, "window_s": 3600, "max_requests": 10, '
    + '"max_cost": 10, "max_wait_s": 30, "block_cooldown_s": 86400}, "resources": {}}');
  const err = await rejects(guard(e, path).acquire("host.test"), PolicyError);
  assert.match(err.message, /finite/);
});

// ---------------------------------------------------------------------------
// 6. Robustness: corrupt state, stale reservations, no bypass
// ---------------------------------------------------------------------------

test("a corrupt state file fails safe and keeps the ratcheted floor", async () => {
  const e = env();
  const clock = new FakeClock();
  const g = guard(e, e.policy({ min_interval_s: 4.0 }), clock);
  await g.declare(RESOURCE, 12.0);
  await g.acquire(RESOURCE);
  writeFileSync(g.statePath(RESOURCE), "{ truncated mid-write");
  const before = clock.now;
  await g.acquire(RESOURCE);
  approx(clock.now - before, 12.0);
  approx(g.status(RESOURCE).floor_s, 12.0);
});

test("an absurd future reservation is clamped", async () => {
  const e = env();
  const clock = new FakeClock();
  const g = guard(e, e.policy({ min_interval_s: 2.0 }), clock);
  await g.acquire(RESOURCE);
  const st = JSON.parse(readFileSync(g.statePath(RESOURCE), "utf8")) as Record<string, unknown>;
  st["last_slot"] = clock.now + 1e9;
  writeFileSync(g.statePath(RESOURCE), JSON.stringify(st));
  const before = clock.now;
  await g.acquire(RESOURCE);
  assert.ok(clock.now - before <= 2.0 + 1e-6);
});

test("a wait longer than max_wait refuses without reserving", async () => {
  const e = env();
  const clock = new FakeClock();
  const g = guard(e, e.policy({ min_interval_s: 100.0, max_wait_s: 10.0 }), clock);
  const first = await g.acquire(RESOURCE);
  const err = await rejects(g.acquire(RESOURCE), WaitTooLong);
  approx(err.retry_after_s, 100.0);
  assert.equal(err.message, `${RESOURCE}: next free slot is 100.0s away, over the 10.0s ceiling for holding a call open. No slot was reserved; come back later.`);
  assert.deepEqual(clock.slept, []);
  clock.now += 100.0;
  const second = await g.acquire(RESOURCE);
  approx(second.granted_at - first.granted_at, 100.0);
});

test("a reservation left by a crashed process expires", async () => {
  const e = env();
  const clock = new FakeClock();
  const g = guard(e, e.policy({ min_interval_s: 3.0 }), clock);
  await g.acquire(RESOURCE);
  clock.now += 3.0;
  const before = clock.now;
  await g.acquire(RESOURCE);
  approx(clock.now - before, 0.0);
});

test("the API has no override knob and no bypass env var", () => {
  const src = readFileSync(LIMITER_SRC, "utf8");
  for (const v of ["EGRESS_GUARD_FORCE", "EGRESS_GUARD_BYPASS", "EGRESS_GUARD_DISABLE"]) assert.ok(!src.includes(v), v);
  const banned = /\b(force|override|bypass|skip|skip_floor|ignore|ignore_floor|no_wait|nowait|allow|unsafe|emergency|urgent|priority)\b/;
  for (const m of ["acquire", "declare", "recordBlock", "status"]) {
    const sig = src.match(new RegExp(`\\n  (?:async )?${m}\\(([^)]*)\\)`));
    assert.ok(sig, m);
    assert.doesNotMatch(sig[1] ?? "", banned, m);
  }
});

test("every refusal shares one base class", () => {
  for (const cls of [CooldownActive, BudgetExhausted, WaitTooLong, PolicyError, Undeclared, PreflightRequired]) {
    assert.ok(cls.prototype instanceof EgressGuardError, cls.name);
  }
  assert.ok(!(InvalidArgument.prototype instanceof EgressGuardError));
});

test("a NaN cooldown in state still refuses", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.0 }));
  await g.recordBlock("host.test", "bot challenge", 3600);
  // Written the way Python's json.dump writes a NaN, a token JSON.parse rejects.
  poisonState(g, "host.test", (raw) => raw.replace(/"cooldown_until": ?[0-9.e+]+/, '"cooldown_until": NaN'));
  unlinkSync(g.blockPath("host.test"));
  const st = g.status("host.test");
  assert.ok(!Number.isNaN(st.cooldown_until));
  assert.match(String(st.cooldown_reason), /held closed/);
  await rejects(g.acquire("host.test"), CooldownActive);
});

test("a NaN event cost in state does not disable the ceiling", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.0, max_cost: 1.0 }));
  await g.acquire("host.test", 0.5);
  poisonState(g, "host.test", (raw) => raw.replace(/"events": ?\[.*?\]\]/, '"events": [[3600.0, NaN]]'));
  await rejects(g.acquire("host.test", 5.0), BudgetExhausted);
});

test("a NaN last_slot in state does not grant immediately", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 30.0, max_wait_s: 1.0 }));
  await g.acquire("host.test");
  poisonState(g, "host.test", (raw) => raw.replace(/"last_slot": ?[0-9.e+]+/, '"last_slot": NaN'));
  await rejects(g.acquire("host.test"), WaitTooLong);
});

test("a state file whose events is a number refuses rather than resetting the budget", async () => {
  // Python's `for item in 5` raises; treating it as "no events" would hand out a fresh budget.
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.0, max_requests: 1 }));
  await g.acquire("host.test");
  poisonState(g, "host.test", (raw) => raw.replace(/"events": ?\[.*?\]\]/, '"events": 5'));
  await rejects(g.acquire("host.test"), TypeError);
});

test("state in the exact shape Python's json.dump writes is read as Python reads it", async () => {
  const e = env();
  const clock = new FakeClock();
  const g = guard(e, e.policy({ min_interval_s: 1.0 }), clock);
  writeFileSync(g.statePath("host.test"),
    '{"resource": "host.test", "floor_s": 7.0, "last_slot": 1000000.0, "cooldown_until": 0.0, '
    + '"cooldown_reason": "", "events": [[999999.5, 2.0], [999990.0, Infinity], [1, 2, 3]], '
    + '"declaration": {"declared_at": 999000.0, "min_interval_s": 7.0, "pushback": "\\u2014 429"}}');
  const st = g.status("host.test");
  approx(st.floor_s, 7.0);
  assert.equal(st.requests_used, 1);
  approx(st.cost_used, 2.0);
  approx(st.next_slot_s, 7.0);
  assert.equal((st.declaration as Record<string, unknown>)["pushback"], "— 429");
  const before = clock.now;
  await g.acquire("host.test");
  approx(clock.now - before, 7.0);
});

test("a recorded block survives whole-file corruption", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 5.0 }));
  await g.recordBlock("host.test", "bot challenge", 86400);
  writeFileSync(g.statePath("host.test"), "{ truncated mid-write");
  assert.match((await rejects(g.acquire("host.test"), CooldownActive)).message, /bot challenge/);
});

test("a recorded block survives state deletion", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 5.0 }));
  await g.recordBlock("host.test", "429 from origin", 3600);
  unlinkSync(g.statePath("host.test"));
  await rejects(g.acquire("host.test"), CooldownActive);
});

test("a sidecar write failure is not swallowed", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.5 }));
  mkdirSync(g.floorPath("host.test"), { recursive: true });
  await assert.rejects(g.declare("host.test", 30.0));
});

for (const bad of [NaN, Infinity]) {
  test(`a non-finite declared interval (${bad}) is refused and never reaches the sidecar`, async () => {
    const e = env();
    const g = guard(e, e.policy({ min_interval_s: 0.5 }));
    await rejects(g.declare("host.test", bad), InvalidArgument);
    approx(g.status("host.test").floor_s, 0.5);
    assert.equal(existsSync(g.floorPath("host.test")), false);
  });
}

test("corrupt state does not lower a ratcheted floor", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 1.0 }));
  await g.declare("host.test", 30.0);
  approx(g.status("host.test").floor_s, 30.0);
  writeFileSync(g.statePath("host.test"), "{ this is not json");
  approx(g.status("host.test").floor_s, 30.0);
});

test("deleted state does not lower a ratcheted floor", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 1.0 }));
  await g.declare("host.test", 25.0);
  unlinkSync(g.statePath("host.test"));
  approx(g.status("host.test").floor_s, 25.0);
});

test("a block recorded while a call is parked cancels the grant", async () => {
  const e = env();
  const clock = new FakeClock();
  const policy = e.policy({ min_interval_s: 5.0, max_wait_s: 30.0 });
  const other = guard(e, policy, clock);
  const g = new EgressGuard({
    stateDir: e.state,
    policyPath: policy,
    timeFn: clock.time,
    sleepFn: async (s) => {
      await other.recordBlock("host.test", "bot challenge");
      await clock.sleep(s);
    },
  });
  await g.acquire("host.test");
  assert.match((await rejects(g.acquire("host.test"), CooldownActive)).message, /bot challenge/);
});

test("resource keys match the Python slug and its sha256 suffix", () => {
  const e = env();
  const g = guard(e, e.policy());
  assert.equal(g.statePath("forum.effectivealtruism.org"), join(e.state, "forum.effectivealtruism.org.3d6934d6d0.json"));
  assert.equal(g.lockPath("__a b/c__"), join(e.state, "a_b_c.0d32702868.lock"));
  assert.equal(g.floorPath("åäö"), join(e.state, "resource.5d0d31f63d.floor"));
});

test("a resource that is not valid UTF-16 is refused", async () => {
  const e = env();
  await rejects(guard(e, e.policy()).acquire("host\ud800"), InvalidArgument);
});

// ---------------------------------------------------------------------------
// 7. Declaration and preflight gates
// ---------------------------------------------------------------------------

test("an undeclared resource is refused", async () => {
  const e = env();
  const err = await rejects(guard(e, e.policy({ min_interval_s: 0.0, require_declaration: true })).acquire("host.test"), Undeclared);
  assert.match(err.message, /blast-radius/);
});

test("a declaration unlocks the resource", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.0, require_declaration: true }));
  await g.declare("host.test", 0.0, {
    expected_requests: 600, expected_cost: 650.0, ceiling_requests: 900, pushback: "403 interstitial or 429",
  });
  assert.equal((await g.acquire("host.test")).resource, "host.test");
  const declared = g.status("host.test").declaration as Record<string, unknown>;
  assert.equal(declared["expected_requests"], 600);
  assert.equal(declared["ceiling_requests"], 900);
  assert.match(String(declared["pushback"]), /403/);
});

test("a declaration is not required by default", async () => {
  const e = env();
  assert.equal((await guard(e, e.policy({ min_interval_s: 0.0 })).acquire("host.test")).resource, "host.test");
});

test("the built-in defaults do not require a declaration", async () => {
  const e = env();
  const g = guard(e, join(e.dir, "absent.json"), new FakeClock());
  assert.equal((await g.acquire("host.test")).resource, "host.test");
});

test("a preflight is required past the threshold", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.0, preflight_after_requests: 3 }));
  for (let i = 0; i < 3; i++) await g.acquire("host.test");
  assert.match((await rejects(g.acquire("host.test"), PreflightRequired)).message, /bounded sample/);
});

test("a recorded preflight unlocks the wider run", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.0, preflight_after_requests: 3 }));
  for (let i = 0; i < 3; i++) await g.acquire("host.test");
  await g.recordPreflight("host.test", [
    { name: "short page mid-window is not end-of-data", passed: true },
    { name: "offset cap triggers a split", passed: true },
    { name: "server total over-counts filtered rows", passed: true },
    { name: "empty window terminates", passed: true },
    { name: "boundary duplicates are deduped", passed: true },
  ], 12);
  assert.equal((await g.acquire("host.test")).resource, "host.test");
  assert.equal((g.status("host.test").preflight as Record<string, unknown>)["sample_requests"], 12);
});

test("a failing preflight is refused, not stored", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.0, preflight_after_requests: 1 }));
  const err = await rejects(g.recordPreflight("host.test", [
    { name: "short page mid-window is not end-of-data", passed: false },
    { name: "empty window terminates", passed: true },
  ], 5), InvalidArgument);
  assert.match(err.message, /short page/);
  assert.equal(g.status("host.test").preflight, null);
});

test("an empty preflight is refused", async () => {
  const e = env();
  await rejects(guard(e, e.policy({ min_interval_s: 0.0 })).recordPreflight("host.test", [], 0), InvalidArgument);
});

for (const truthy of ["false", "no", 0.0, 1, [], {}]) {
  test(`preflight passed=${JSON.stringify(truthy)} is not a boolean and is refused`, async () => {
    const e = env();
    const g = guard(e, e.policy({ min_interval_s: 0.0, preflight_after_requests: 1 }));
    await rejects(g.recordPreflight("host.test", [{ name: "short page is not end-of-data", passed: truthy }], 1), InvalidArgument);
    assert.equal(g.status("host.test").preflight, null);
  });
}

test("a preflight check with a blank name is refused", async () => {
  const e = env();
  await rejects(guard(e, e.policy()).recordPreflight("host.test", [{ name: " \x1c", passed: true }], 1), InvalidArgument);
});

test("a declaration still ratchets the floor", async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.0 }));
  await g.declare("host.test", 9.0, { expected_requests: 10 });
  approx(await g.declare("host.test", 0.1, { expected_requests: 20 }), 9.0);
  approx(g.status("host.test").floor_s, 9.0);
  assert.equal((g.status("host.test").declaration as Record<string, unknown>)["expected_requests"], 20);
});

// ---------------------------------------------------------------------------
// 8. Cross-process behaviour (real subprocesses, real clock, no network)
// ---------------------------------------------------------------------------

function child(args: string[]): { proc: ChildProcess; out: () => Promise<string> } {
  const proc = spawn(process.execPath, [CHILD, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  children.push(proc);
  let out = "";
  let err = "";
  proc.stdout?.on("data", (c: Buffer) => (out += c.toString()));
  proc.stderr?.on("data", (c: Buffer) => (err += c.toString()));
  const exited = new Promise<number | null>((resolve) => proc.on("exit", resolve));
  return {
    proc,
    out: async () => {
      const code = await exited;
      assert.equal(code, 0, `child exited ${code}: ${err}`);
      return out;
    },
  };
}

test("concurrent processes share one cadence", { timeout: 90_000 }, async () => {
  // The policy minimum is 200x smaller than the declared interval, so the
  // cadence can only come from the declaration propagating across processes.
  const e = env();
  const floor = 2.0;
  const policy = e.policy({ min_interval_s: 0.01, max_wait_s: 60.0 });
  await guard(e, policy).declare("concurrent.example", floor);
  const runs = [floor, 0.0, 0.001].map((d) => child(["acquire", e.state, policy, "concurrent.example", "4", String(d)]));
  const pairs = (await Promise.all(runs.map((r) => r.out()))).flatMap((o) => JSON.parse(o) as number[][]);
  const slots = pairs.map((p) => p[0] as number).sort((a, b) => a - b);
  const granted = pairs.map((p) => p[1] as number).sort((a, b) => a - b);
  assert.equal(slots.length, 12);
  assert.ok(Math.min(...gaps(slots)) >= floor - 1e-9, String(gaps(slots)));
  assert.ok(granted[11]! - granted[0]! >= floor * 11 * 0.9);
});

test("a declared floor propagates to other processes", { timeout: 60_000 }, async () => {
  const e = env();
  const policy = e.policy({ min_interval_s: 0.01, max_wait_s: 60.0 });
  await guard(e, policy).declare("host.test", 2.0);
  const runs = [0, 1].map(() => child(["acquire", e.state, policy, "host.test", "2", "0.01"]));
  const slots = (await Promise.all(runs.map((r) => r.out()))).flatMap((o) => (JSON.parse(o) as number[][]).map((p) => p[0] as number));
  slots.sort((a, b) => a - b);
  assert.ok(Math.min(...gaps(slots)) >= 2.0 - 1e-6, String(gaps(slots)));
});

test("a killed lock holder does not wedge the limiter", { timeout: 30_000 }, async () => {
  const e = env();
  const policy = e.policy({ min_interval_s: 0.0 });
  const { proc } = child(["hold", e.state, policy, "stale.example"]);
  await new Promise<void>((resolve) => proc.stdout?.once("data", () => resolve()));
  proc.kill("SIGKILL");
  await new Promise((resolve) => proc.once("exit", resolve));
  const started = Date.now();
  await guard(e, policy).acquire("stale.example");
  assert.ok(Date.now() - started < 5000);
});

test("a flock held by another program, as the Python sink proxy takes it, blocks acquire", { timeout: 30_000 }, async () => {
  const e = env();
  const g = guard(e, e.policy({ min_interval_s: 0.0 }));
  // flock(1) -o: the lock lives exactly as long as the flock process.
  const holder = spawn(FLOCK, ["-o", g.lockPath(RESOURCE), "sleep", "1.5"], { stdio: "ignore" });
  children.push(holder);
  for (let i = 0; i < 100 && !existsSync(g.lockPath(RESOURCE)); i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 200));
  const started = Date.now();
  await g.acquire(RESOURCE);
  assert.ok(Date.now() - started >= 1000, `acquired after ${Date.now() - started}ms while the lock was held`);
});
