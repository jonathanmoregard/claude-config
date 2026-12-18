// Cross-process floor-cadence limiter with cooldowns and a cost-weighted budget.
//
// The TypeScript twin of runtime/egress_guard/limiter.py, which the egress-sink
// proxy still runs. Both read and write the same state directory and take the
// same flock(2) lock per resource, so a request through the proxy and a slot
// taken over MCP share one cadence, one budget and one cooldown. File names,
// file shapes, defaults and every refusal below match the Python module;
// change one and the other changes with it.
//
// The invariant is a FLOOR: the effective cadence for a resource is the
// strictest interval any participant has declared, never the caller's own.
//
// Every acquisition takes a SLOT. Under an exclusive lock the guard computes
// `slot = max(now, last_slot + floor)`, records it, releases the lock, and only
// then sleeps until the slot. Three ways a call is refused rather than delayed:
// a cooldown in force, a spent rolling-window budget, a queue deeper than
// max_wait_s (nothing reserved). There is no override flag and no force
// parameter: widening a limit means editing the policy file.
//
// EGRESS_GUARD_POLICY and EGRESS_GUARD_STATE select WHICH policy and state the
// guard uses; the shipped server is registered with an empty env.
//
// State: one JSON file per resource under the state dir, guarded by a sibling
// `.lock` via flock(2). The kernel releases it when the holder dies. Unreadable
// state is treated as "a request just went out" rather than "no history".
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type JsonObject = { [k: string]: Json };

export interface Policy {
  min_interval_s: number;
  window_s: number;
  max_requests: number;
  max_cost: number;
  max_wait_s: number;
  block_cooldown_s: number;
  require_declaration: boolean;
  preflight_after_requests: number;
  [extra: string]: Json;
}

export interface PolicyDoc { defaults: JsonObject; resources: JsonObject }

// Conservative built-ins, used when no policy file exists.
export const DEFAULT_POLICY: { defaults: Policy; resources: JsonObject } = {
  defaults: {
    min_interval_s: 5.0,
    window_s: 3600.0,
    max_requests: 120,
    max_cost: 600.0,
    max_wait_s: 60.0,
    block_cooldown_s: 86400.0,
    require_declaration: false,
    preflight_after_requests: 0,
  },
  resources: {},
};

// A reservation further ahead than this is corruption or a clock jump.
export const SANITY_HORIZON_S = 86400.0;
// How long an unreadable cooldown holds the resource closed.
export const CORRUPT_COOLDOWN_S = 86400.0;
// Floor for the server's shutdown drain; the real timeout derives from the policy.
export const MIN_DRAIN_TIMEOUT_S = 900.0;

const NUMERIC_FIELDS = [
  "min_interval_s", "window_s", "max_requests", "max_cost", "max_wait_s", "block_cooldown_s", "preflight_after_requests",
] as const;
// Counts: a fraction truncates toward zero, and 0 means "gate off".
const INTEGER_FIELDS = ["max_requests", "preflight_after_requests"] as const;
const BOOLEAN_FIELDS = ["require_declaration"] as const;
// Zero here is a disabled limit that still reports itself as configured.
const POSITIVE_FIELDS = ["window_s", "block_cooldown_s"] as const;

const SLUG_RE = /[^A-Za-z0-9._-]+/g;
// Python's str.strip() whitespace, which is not JavaScript's trim() set.
const PY_SPACE = "\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_STRIP_RE = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, "g");

/** util-linux flock(1), which takes flock(2) on an inherited fd exactly as Python's fcntl.flock does. */
export const FLOCK = ["/run/current-system/sw/bin/flock", "/usr/bin/flock", "/bin/flock"].find((p) => existsSync(p)) ?? "flock";

// ---------------------------------------------------------------- refusals

/** Base class for every refusal this module can issue. */
export class EgressGuardError extends Error {
  override name = "EgressGuardError";
}

/** The policy file exists but cannot be trusted. Fails closed. */
export class PolicyError extends EgressGuardError {
  override name = "PolicyError";
}

/** An argument the guard will not act on (Python's ValueError). */
export class InvalidArgument extends Error {
  override name = "InvalidArgument";
}

export class CooldownActive extends EgressGuardError {
  override name = "CooldownActive";
  readonly resource: string;
  readonly remaining_s: number;
  readonly until: number;
  readonly reason: string;
  constructor(resource: string, remaining_s: number, until: number, reason: string) {
    const why = reason || "unspecified";
    super(
      `${resource}: cooldown active, ${fixed(remaining_s, 0)}s remaining `
      + `(until epoch ${fixed(until, 0)}) — reason: ${why}. `
      + "Do not retry sooner, do not change identity, do not route around it. "
      + "Schedule the retry for after the cooldown.",
    );
    this.resource = resource;
    this.remaining_s = remaining_s;
    this.until = until;
    this.reason = why;
  }
}

export class BudgetExhausted extends EgressGuardError {
  override name = "BudgetExhausted";
  readonly resource: string;
  readonly kind: "requests" | "cost";
  readonly used: number;
  readonly limit: number;
  readonly window_s: number;
  readonly retry_after_s: number;
  constructor(resource: string, kind: "requests" | "cost", used: number, limit: number, window_s: number, retry_after_s: number) {
    super(
      `${resource}: ${kind} budget exhausted — ${pyG(used)}/${pyG(limit)} in the `
      + `last ${fixed(window_s, 0)}s. Earliest capacity in ${fixed(retry_after_s, 0)}s. `
      + "Raise the ceiling by editing the egress policy file, not in code.",
    );
    this.resource = resource;
    this.kind = kind;
    this.used = used;
    this.limit = limit;
    this.window_s = window_s;
    this.retry_after_s = retry_after_s;
  }
}

export class WaitTooLong extends EgressGuardError {
  override name = "WaitTooLong";
  readonly resource: string;
  readonly retry_after_s: number;
  readonly max_wait_s: number;
  constructor(resource: string, retry_after_s: number, max_wait_s: number) {
    super(
      `${resource}: next free slot is ${fixed(retry_after_s, 1)}s away, over the `
      + `${fixed(max_wait_s, 1)}s ceiling for holding a call open. No slot was `
      + "reserved; come back later.",
    );
    this.resource = resource;
    this.retry_after_s = retry_after_s;
    this.max_wait_s = max_wait_s;
  }
}

export class Undeclared extends EgressGuardError {
  override name = "Undeclared";
  readonly resource: string;
  constructor(resource: string) {
    super(
      `${resource} has no blast-radius declaration. Declare expected volume, `
      + "cost, ceiling and what pushback looks like before first contact.",
    );
    this.resource = resource;
  }
}

export class PreflightRequired extends EgressGuardError {
  override name = "PreflightRequired";
  readonly resource: string;
  readonly used: number;
  readonly threshold: number;
  constructor(resource: string, used: number, threshold: number) {
    super(
      `${resource} has had ${used} grants (threshold ${threshold}) with no recorded `
      + "preflight. Prove the invariants on a bounded sample — short pages, "
      + "offset caps, over-counted totals, empty windows, duplicates — then "
      + "record the result before going wider.",
    );
    this.resource = resource;
    this.used = used;
    this.threshold = threshold;
  }
}

// ---------------------------------------------------------------- records

/** Permission to make exactly one request against `resource`, in Python's `Grant.as_dict()` shape. */
export interface Grant {
  resource: string;
  slot_at: number;
  granted_at: number;
  waited_s: number;
  floor_s: number;
  cost: number;
  window_s: number;
  requests_used: number;
  max_requests: number;
  cost_used: number;
  max_cost: number;
}

export interface Status {
  resource: string;
  registered: boolean;
  floor_s: number;
  cooldown_until: number;
  cooldown_remaining_s: number;
  cooldown_reason: string;
  window_s: number;
  requests_used: number;
  max_requests: number;
  cost_used: number;
  max_cost: number;
  max_wait_s: number;
  next_slot_s: number;
  declaration: JsonObject | null;
  preflight: JsonObject | null;
  policy_path: string;
  state_path: string;
}

export interface PreflightRecord { at: number; sample_requests: number; checks: string[] }

export interface Declaration {
  expected_requests?: number | undefined;
  expected_cost?: number | undefined;
  ceiling_requests?: number | undefined;
  pushback?: string | undefined;
  description?: string | undefined;
}

interface State {
  resource: string;
  floor_s: number;
  last_slot: number | null;
  cooldown_until: number;
  cooldown_reason: string;
  events: [number, number][];
  declaration?: JsonObject;
  preflight?: JsonObject;
}

export interface GuardOptions {
  stateDir?: string | undefined;
  policyPath?: string | undefined;
  timeFn?: () => number;
  sleepFn?: (seconds: number) => Promise<void>;
}

function defaultStateDir(): string {
  const env = process.env["EGRESS_GUARD_STATE"];
  if (env) return env;
  const xdg = process.env["XDG_STATE_HOME"];
  if (xdg) return join(xdg, "egress-guard");
  const home = homedir();
  if (home) return join(home, ".local", "state", "egress-guard");
  return join(tmpdir(), "egress-guard");
}

function defaultPolicyPath(): string {
  const env = process.env["EGRESS_GUARD_POLICY"];
  if (env) return env;
  return fileURLToPath(new URL("egress-policy.json", import.meta.url));
}

/** The single chokepoint. State is shared on disk; nothing here takes a force, override or bypass argument. */
export class EgressGuard {
  readonly stateDir: string;
  readonly policyPath: string;
  private readonly time: () => number;
  private readonly sleep: (seconds: number) => Promise<void>;

  constructor(opts: GuardOptions = {}) {
    this.stateDir = opts.stateDir || defaultStateDir();
    this.policyPath = opts.policyPath || defaultPolicyPath();
    this.time = opts.timeFn ?? (() => Date.now() / 1000);
    this.sleep = opts.sleepFn ?? ((s) => delay(s * 1000));
  }

  // -- policy ----------------------------------------------------------

  /** Read the policy fresh. Missing → built-ins. Present but malformed → refuse everything. */
  loadPolicy(): PolicyDoc {
    let doc: Json;
    try {
      doc = parseJson(readFileSync(this.policyPath));
    } catch (err) {
      if (isErrno(err, "ENOENT")) return DEFAULT_POLICY;
      throw new PolicyError(
        `egress policy ${this.policyPath} is unreadable (${errText(err)}). Refusing `
        + "all egress until it parses.",
      );
    }
    if (!isObject(doc)) throw new PolicyError(`egress policy ${this.policyPath} is not an object.`);
    const defaults = or(get(doc, "defaults"), {});
    const resources = or(get(doc, "resources"), {});
    if (!isObject(defaults) || !isObject(resources)) {
      throw new PolicyError(`egress policy ${this.policyPath}: 'defaults' and 'resources' must both be objects.`);
    }
    return { defaults, resources };
  }

  /** Effective limits for `resource`: built-ins < defaults < per-resource. */
  resourcePolicy(resource: string): Policy {
    const doc = this.loadPolicy();
    const merged: Record<string, Json | undefined> = Object.create(null) as Record<string, Json | undefined>;
    const update = (src: JsonObject): void => { for (const [k, v] of Object.entries(src)) merged[k] = v; };
    update(DEFAULT_POLICY.defaults);
    update(or(doc.defaults, {}) as JsonObject);
    const override = get(or(doc.resources, {}) as JsonObject, resource);
    if (override !== undefined && override !== null) {
      if (!isObject(override)) throw new PolicyError(`egress policy: resources[${pyRepr(resource)}] must be an object.`);
      update(override);
    }
    const r = pyRepr(resource);
    for (const field of NUMERIC_FIELDS) {
      const value = merged[field];
      if (typeof value !== "number") throw new PolicyError(`egress policy: ${r}.${field} must be a number (got ${pyRepr(value)}).`);
      if (!Number.isFinite(value)) throw new PolicyError(`egress policy: ${r}.${field} must be finite (got ${pyRepr(value)}).`);
      if (value < 0) throw new PolicyError(`egress policy: ${r}.${field} must not be negative.`);
    }
    for (const field of POSITIVE_FIELDS) {
      if ((merged[field] as number) <= 0) {
        throw new PolicyError(
          `egress policy: ${r}.${field} must be greater than zero `
          + `(got ${pyRepr(merged[field])}; zero silently disables the limit it appears to configure).`,
        );
      }
    }
    for (const field of INTEGER_FIELDS) {
      if (!Number.isInteger(merged[field])) {
        throw new PolicyError(
          `egress policy: ${r}.${field} is a count and must be a whole number `
          + `(got ${pyRepr(merged[field])}; fractions truncate toward zero, which silently disables the limit).`,
        );
      }
    }
    for (const field of BOOLEAN_FIELDS) {
      if (field in merged && typeof merged[field] !== "boolean") {
        throw new PolicyError(`egress policy: ${r}.${field} must be true or false (got ${pyRepr(merged[field])}).`);
      }
    }
    return merged as unknown as Policy;
  }

  // -- paths and locking ------------------------------------------------

  private slug(resource: string): string {
    if (!resource.isWellFormed()) {
      throw new InvalidArgument(`resource ${pyRepr(resource)} is not valid UTF-8 text (lone surrogate)`);
    }
    const cleaned = resource.replace(SLUG_RE, "_").replace(/^_+|_+$/g, "") || "resource";
    const digest = createHash("sha256").update(resource, "utf8").digest("hex").slice(0, 10);
    return `${cleaned.slice(0, 80)}.${digest}`;
  }

  statePath(resource: string): string { return join(this.stateDir, this.slug(resource) + ".json"); }
  lockPath(resource: string): string { return join(this.stateDir, this.slug(resource) + ".lock"); }
  floorPath(resource: string): string { return join(this.stateDir, this.slug(resource) + ".floor"); }
  blockPath(resource: string): string { return join(this.stateDir, this.slug(resource) + ".block"); }

  /** A recorded block, kept apart from the mutable state file so losing history never makes us less careful. */
  private sidecarCooldown(resource: string): [number, string] {
    try {
      const doc = parseJson(readFileSync(this.blockPath(resource)));
      if (!isObject(doc)) return [0.0, ""];
      return [asFloat(get(doc, "cooldown_until"), 0.0), pyStr(or(get(doc, "reason"), ""))];
    } catch {
      return [0.0, ""];
    }
  }

  private extendSidecarCooldown(resource: string, until: number, reason: string): void {
    const [current] = this.sidecarCooldown(resource);
    if (until <= current) return;
    atomicWrite(this.blockPath(resource), JSON.stringify({ cooldown_until: until, reason }));
  }

  /** The ratchet, kept apart from the mutable state file: losing history must never make us FASTER. */
  private sidecarFloor(resource: string): number {
    try {
      const doc = parseJson(readFileSync(this.floorPath(resource)));
      if (!isObject(doc)) return 0.0;
      return asFloat(get(doc, "floor_s"), 0.0);
    } catch {
      return 0.0;
    }
  }

  private raiseSidecarFloor(resource: string, floor: number): void {
    if (floor <= this.sidecarFloor(resource)) return;
    // Deliberately not swallowed: without the ratchet backup a later state
    // corruption drops the floor to the policy minimum.
    atomicWrite(this.floorPath(resource), JSON.stringify({ floor_s: floor }));
  }

  /**
   * Exclusive cross-process lock for one resource: flock(2) on the `.lock`
   * file, compatible with the Python limiter's fcntl.flock. flock(1) takes the
   * lock on a descriptor this process opened and passes it as fd 3; the lock
   * belongs to that open file and is released when this process closes it, or
   * dies.
   */
  async locked<T>(resource: string, fn: () => Promise<T> | T): Promise<T> {
    const path = this.lockPath(resource);
    mkdirSync(this.stateDir, { recursive: true });
    const fd = openSync(path, "a+");
    try {
      await flockExclusive(fd, path);
      return await fn();
    } finally {
      closeSync(fd);
    }
  }

  // -- state ------------------------------------------------------------

  private freshState(resource: string): State {
    return { resource, floor_s: 0.0, last_slot: null, cooldown_until: 0.0, cooldown_reason: "", events: [] };
  }

  /** Load state. Missing → no history. Present but corrupt → assume a request just went out. */
  private readState(resource: string, now: number): State {
    let raw: Json;
    try {
      raw = parseJson(readFileSync(this.statePath(resource)));
    } catch (err) {
      const state = this.freshState(resource);
      if (!isErrno(err, "ENOENT")) state.last_slot = now;
      return this.mergeSidecars(resource, state);
    }
    const state = this.freshState(resource);
    if (!isObject(raw)) {
      state.last_slot = now;
      return this.mergeSidecars(resource, state);
    }
    state.floor_s = asFloat(get(raw, "floor_s"), 0.0);
    const reason = get(raw, "cooldown_reason");
    state.cooldown_reason = typeof reason === "string" ? reason : "";

    const cooldownRaw = get(raw, "cooldown_until");
    if (cooldownRaw === undefined || cooldownRaw === null) {
      state.cooldown_until = 0.0;
    } else if (isFiniteNumber(cooldownRaw)) {
      state.cooldown_until = cooldownRaw;
    } else {
      // A cooldown we cannot read is not an absent cooldown: stay closed.
      state.cooldown_until = now + CORRUPT_COOLDOWN_S;
      state.cooldown_reason = pyStr(or(reason, "unspecified")) + " (cooldown timestamp unreadable; held closed)";
    }

    const lastSlot = get(raw, "last_slot");
    if (isFiniteNumber(lastSlot)) {
      state.last_slot = lastSlot > now + SANITY_HORIZON_S ? now : lastSlot;
    } else if (lastSlot === undefined || lastSlot === null) {
      state.last_slot = null;
    } else {
      // Junk, including NaN, which would hand out an immediate slot.
      state.last_slot = now;
    }

    const events: [number, number][] = [];
    const rawEvents = or(get(raw, "events"), []);
    // Python iterates whatever is there: a dict or string yields no valid
    // event, a number raises and refuses the call. Never "no history".
    if (typeof rawEvents === "number" || rawEvents === true) {
      throw new TypeError(`'${typeof rawEvents === "number" ? "int" : "bool"}' object is not iterable`);
    }
    for (const item of Array.isArray(rawEvents) ? rawEvents : []) {
      if (Array.isArray(item) && item.length === 2 && isFiniteNumber(item[0]) && isFiniteNumber(item[1])) {
        events.push([item[0] > now + SANITY_HORIZON_S ? now : item[0], item[1]]);
      }
    }
    state.events = events;

    // Declaration and preflight are records, not counters: carry them through.
    const declaration = get(raw, "declaration");
    if (isObject(declaration)) state.declaration = declaration;
    const preflight = get(raw, "preflight");
    if (isObject(preflight)) state.preflight = preflight;

    return this.mergeSidecars(resource, state);
  }

  /** Fold in the records that must outlive the state file: the strictest floor and the latest cooldown win. */
  private mergeSidecars(resource: string, state: State): State {
    state.floor_s = Math.max(asFloat(state.floor_s, 0.0), this.sidecarFloor(resource));
    const [until, reason] = this.sidecarCooldown(resource);
    if (until > asFloat(state.cooldown_until, 0.0)) {
      state.cooldown_until = until;
      state.cooldown_reason = reason || state.cooldown_reason;
    }
    return state;
  }

  private writeState(resource: string, state: State): void {
    atomicWrite(this.statePath(resource), JSON.stringify(state));
  }

  /** Strictest wins. The caller's own interval can only raise the floor. */
  private effectiveFloor(state: State, policy: Policy, declared: number | null, resource: string): number {
    const candidates = [policy.min_interval_s, asFloat(state.floor_s, 0.0), this.sidecarFloor(resource)];
    if (declared !== null) candidates.push(declared);
    return Math.max(...candidates);
  }

  // -- public API -------------------------------------------------------

  /** Register `resource` and ratchet its floor up to `minIntervalS`; returns the effective floor. */
  async declare(resource: string, minIntervalS: number, blast: Declaration = {}): Promise<number> {
    const interval = finite(minIntervalS, "min_interval_s");
    if (interval < 0) throw new InvalidArgument("min_interval_s must not be negative");
    const policy = this.resourcePolicy(resource);
    const now = this.time();
    return this.locked(resource, () => {
      const state = this.readState(resource, now);
      const floor = this.effectiveFloor(state, policy, interval, resource);
      state.floor_s = floor;
      this.raiseSidecarFloor(resource, floor);
      const declaration: JsonObject = { ...(state.declaration ?? {}) };
      declaration["declared_at"] = now;
      declaration["min_interval_s"] = interval;
      for (const key of ["expected_requests", "expected_cost", "ceiling_requests"] as const) {
        const value = blast[key];
        if (value !== undefined) declaration[key] = finite(value, key);
      }
      for (const key of ["pushback", "description"] as const) {
        const value = blast[key];
        if (value !== undefined) declaration[key] = value;
      }
      state.declaration = declaration;
      this.writeState(resource, state);
      return floor;
    });
  }

  /** Record that bounded-sample invariant checks PASSED. A failing check is refused rather than stored. */
  async recordPreflight(resource: string, checks: unknown[], sampleRequests: number): Promise<PreflightRecord> {
    if (checks.length === 0) {
      throw new InvalidArgument("checks must not be empty — name the invariants you actually proved.");
    }
    const names: string[] = [];
    const failed: string[] = [];
    for (const c of checks) {
      if (!isObject(c as Json)) throw new InvalidArgument("each check must be an object with name and passed");
      const check = c as JsonObject;
      const passed = get(check, "passed");
      // STRICT bool: the string "false" is truthy and would record a red preflight as green.
      if (typeof passed !== "boolean") {
        const shown = Object.hasOwn(check, "name") ? check["name"] : "?";
        throw new InvalidArgument(`check ${pyRepr(shown)}: \`passed\` must be a boolean, got ${pyRepr(passed)}`);
      }
      const name = get(check, "name");
      if (typeof name !== "string" || !pyStrip(name)) throw new InvalidArgument("each check needs a non-empty name");
      names.push(name);
      if (!passed) failed.push(name);
    }
    if (failed.length > 0) {
      throw new InvalidArgument("preflight has failing checks and will not be recorded: " + failed.join(", "));
    }
    const now = this.time();
    const record: PreflightRecord = {
      at: now,
      sample_requests: Math.trunc(finite(sampleRequests, "sample_requests")),
      checks: names,
    };
    await this.locked(resource, () => {
      const state = this.readState(resource, now);
      state.preflight = { ...record };
      this.writeState(resource, state);
    });
    return record;
  }

  /** Record pushback: refuse every caller until the cooldown ends. Cooldowns only ever extend. */
  async recordBlock(resource: string, reason: string, cooldownS?: number): Promise<number> {
    // The policy is consulted only for its default: a malformed policy must
    // not stop us RECORDING pushback we were explicitly told about.
    const raw = cooldownS === undefined ? this.resourcePolicy(resource).block_cooldown_s : cooldownS;
    const cooldown = finite(raw, "cooldown_s");
    if (cooldown <= 0) throw new InvalidArgument("cooldown_s must be positive — a zero cooldown blocks nothing");
    const now = this.time();
    return this.locked(resource, () => {
      const state = this.readState(resource, now);
      const previous = asFloat(state.cooldown_until, 0.0);
      const until = Math.max(previous, now + cooldown);
      if (until > previous) state.cooldown_reason = reason;
      state.cooldown_until = until;
      this.writeState(resource, state);
      this.extendSidecarCooldown(resource, until, state.cooldown_reason);
      return until;
    });
  }

  /** Current floor, cooldown and budget consumption, without taking a slot. */
  status(resource: string): Status {
    const policy = this.resourcePolicy(resource);
    const now = this.time();
    const registered = existsSync(this.statePath(resource));
    const state = this.readState(resource, now);
    const floor = this.effectiveFloor(state, policy, null, resource);
    const window = policy.window_s;
    const events = liveEvents(state.events, now, window);
    const cooldownUntil = asFloat(state.cooldown_until, 0.0);
    const nextSlot = state.last_slot === null ? now : Math.max(now, state.last_slot + floor);
    return {
      resource,
      registered,
      floor_s: floor,
      cooldown_until: cooldownUntil,
      cooldown_remaining_s: Math.max(0.0, cooldownUntil - now),
      cooldown_reason: state.cooldown_reason,
      window_s: window,
      requests_used: events.length,
      max_requests: policy.max_requests,
      cost_used: round(sum(events), 6),
      max_cost: policy.max_cost,
      max_wait_s: policy.max_wait_s,
      next_slot_s: Math.max(0.0, nextSlot - now),
      declaration: nonEmpty(state.declaration),
      preflight: nonEmpty(state.preflight),
      policy_path: this.policyPath,
      state_path: this.statePath(resource),
    };
  }

  /**
   * Take one slot against `resource`, waiting for the shared cadence. Refuses
   * with CooldownActive, Undeclared, PreflightRequired, BudgetExhausted or
   * WaitTooLong rather than letting anything through early, in that order.
   */
  async acquire(resource: string, cost = 1.0, minIntervalS?: number): Promise<Grant> {
    cost = finite(cost, "cost");
    if (cost < 0) throw new InvalidArgument("cost must not be negative");
    let declared: number | null = null;
    if (minIntervalS !== undefined) {
      declared = finite(minIntervalS, "min_interval_s");
      if (declared < 0) throw new InvalidArgument("min_interval_s must not be negative");
    }

    const policy = this.resourcePolicy(resource);
    const window = policy.window_s;
    const maxRequests = policy.max_requests;
    const maxCost = policy.max_cost;
    const maxWait = policy.max_wait_s;

    const now = this.time();
    const reserved = await this.locked(resource, () => {
      const state = this.readState(resource, now);
      const floor = this.effectiveFloor(state, policy, declared, resource);
      // Persist the ratchet even on the refusal paths below.
      state.floor_s = floor;
      this.raiseSidecarFloor(resource, floor);

      const cooldownUntil = asFloat(state.cooldown_until, 0.0);
      if (cooldownUntil > now) {
        this.writeState(resource, state);
        throw new CooldownActive(resource, cooldownUntil - now, cooldownUntil, state.cooldown_reason);
      }

      if (policy.require_declaration && nonEmpty(state.declaration) === null) {
        this.writeState(resource, state);
        throw new Undeclared(resource);
      }

      const events = liveEvents(state.events, now, window);
      const requestsUsed = events.length;
      const costUsed = sum(events);

      const preflightAfter = policy.preflight_after_requests;
      if (preflightAfter && requestsUsed >= preflightAfter && nonEmpty(state.preflight) === null) {
        state.events = events;
        this.writeState(resource, state);
        throw new PreflightRequired(resource, requestsUsed, preflightAfter);
      }

      if (requestsUsed + 1 > maxRequests) {
        state.events = events;
        this.writeState(resource, state);
        throw new BudgetExhausted(resource, "requests", requestsUsed + 1, maxRequests, window,
          retryAfterRequests(events, now, window, maxRequests));
      }
      if (costUsed + cost > maxCost) {
        state.events = events;
        this.writeState(resource, state);
        throw new BudgetExhausted(resource, "cost", costUsed + cost, maxCost, window,
          retryAfterCost(events, now, window, maxCost, cost, costUsed));
      }

      const slot = state.last_slot === null ? now : Math.max(now, state.last_slot + floor);
      const wait = slot - now;
      if (wait > maxWait) {
        state.events = events;
        this.writeState(resource, state);
        throw new WaitTooLong(resource, wait, maxWait);
      }

      events.push([slot, cost]);
      state.events = events;
      state.last_slot = slot;
      this.writeState(resource, state);
      return { slot, wait, floor, requestsUsed: events.length, costUsed };
    });

    if (reserved.wait > 0) {
      await this.sleepUntil(reserved.slot);
      // Pushback can land while this call is parked; without this re-check the
      // reserved slot still fires after the resource told us to stop.
      await this.locked(resource, () => {
        const state = this.readState(resource, this.time());
        const cooldownUntil = asFloat(state.cooldown_until, 0.0);
        const nowAfter = this.time();
        if (cooldownUntil > nowAfter) {
          throw new CooldownActive(resource, cooldownUntil - nowAfter, cooldownUntil, state.cooldown_reason);
        }
      });
    }
    const grantedAt = this.time();
    return {
      resource,
      slot_at: reserved.slot,
      granted_at: grantedAt,
      waited_s: round(Math.max(0.0, grantedAt - now), 3),
      floor_s: reserved.floor,
      cost,
      window_s: window,
      requests_used: reserved.requestsUsed,
      max_requests: maxRequests,
      cost_used: round(reserved.costUsed + cost, 3),
      max_cost: maxCost,
    };
  }

  /** Sleep until wall time reaches `target`, tolerating short sleeps. */
  private async sleepUntil(target: number, maxIterations = 1000): Promise<void> {
    for (let i = 0; i < maxIterations; i++) {
      const remaining = target - this.time();
      if (remaining <= 0) return;
      await this.sleep(remaining);
    }
  }
}

// ---------------------------------------------------------------- helpers

function flockExclusive(fd: number, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(FLOCK, ["--exclusive", "3"], { stdio: ["ignore", "ignore", "pipe", fd] });
    let stderr = "";
    child.stderr?.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", (err) => reject(new Error(`cannot lock ${path}: ${err.message}`)));
    child.on("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`cannot lock ${path}: ${FLOCK} exited ${code ?? signal}${stderr ? `: ${stderr.trim()}` : ""}`));
    });
  });
}

function atomicWrite(path: string, text: string): void {
  const tmp = `${path}.tmp.${process.pid}`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// Stands in for a bare token while JSON.parse runs; written as a JSON escape, read back as the decoded string.
const NON_FINITE = "\u0000egress-guard-non-finite:";
const NON_FINITE_ESCAPED = "\\u0000egress-guard-non-finite:";
const NON_FINITE_TOKENS = /"(?:[^"\\]|\\.)*"|(-?Infinity|NaN)/g;

/**
 * JSON as Python's json.load reads it: strict UTF-8 (a BOM is an error), and
 * the bare tokens NaN, Infinity and -Infinity accepted as numbers, so a value
 * Python would reject as non-finite is rejected here for the same reason
 * rather than turning the whole file into a parse error.
 */
export function parseJson(bytes: Uint8Array): Json {
  const text = UTF8.decode(bytes).replace(NON_FINITE_TOKENS, (m: string, token?: string) => (token ? `"${NON_FINITE_ESCAPED}${token}"` : m));
  return JSON.parse(text, (_k, v: unknown) => {
    if (typeof v === "string" && v.startsWith(NON_FINITE)) return Number(v.slice(NON_FINITE.length));
    return v;
  }) as Json;
}

function isObject(v: Json | undefined): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Own-property lookup: a resource named "constructor" must not read Object.prototype. */
function get(obj: JsonObject, key: string): Json | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/** Python's `value or fallback`: None, False, 0, "", [] and {} fall through; NaN does not. */
function or(v: Json | undefined, fallback: Json): Json {
  if (v === undefined || v === null || v === false || v === 0 || v === "") return fallback;
  if (Array.isArray(v) && v.length === 0) return fallback;
  if (isObject(v) && Object.keys(v).length === 0) return fallback;
  return v;
}

function nonEmpty(v: JsonObject | undefined): JsonObject | null {
  return v !== undefined && Object.keys(v).length > 0 ? v : null;
}

function isFiniteNumber(v: Json | undefined): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** Coerce a value read from STATE, which is untrusted: non-finite values fall back rather than propagate. */
function asFloat(v: Json | undefined, fallback: number): number {
  return isFiniteNumber(v) ? v : fallback;
}

/** Reject NaN and infinity at the door: every comparison against NaN is false. */
function finite(value: number, name: string): number {
  if (typeof value !== "number") throw new InvalidArgument(`${name} must be a number`);
  if (!Number.isFinite(value)) throw new InvalidArgument(`${name} must be finite, got ${pyRepr(value)}`);
  return value;
}

function isErrno(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === code;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function liveEvents(events: [number, number][], now: number, window: number): [number, number][] {
  const cutoff = now - window;
  return events.filter(([ts]) => ts > cutoff).map(([ts, c]) => [ts, c]);
}

function sum(events: [number, number][]): number {
  let total = 0;
  for (const [, c] of events) total += c;
  return total;
}

/** When the request ceiling next frees a slot. */
function retryAfterRequests(events: [number, number][], now: number, window: number, maxRequests: number): number {
  if (maxRequests <= 0 || events.length === 0) return window;
  const needToDrop = events.length + 1 - maxRequests;
  const ordered = events.map(([ts]) => ts).sort((a, b) => a - b);
  if (needToDrop > ordered.length) return window;
  return Math.max(0.0, (ordered[needToDrop - 1] as number) + window - now);
}

/** When the cost ceiling next frees enough room for `cost`. */
function retryAfterCost(events: [number, number][], now: number, window: number, maxCost: number, cost: number, costUsed: number): number {
  if (cost > maxCost || events.length === 0) return window;
  const need = costUsed + cost - maxCost;
  let freed = 0.0;
  for (const [ts, c] of [...events].sort((a, b) => a[0] - b[0])) {
    freed += c;
    if (freed >= need) return Math.max(0.0, ts + window - now);
  }
  return window;
}

// -- Python-compatible text ---------------------------------------------

/** Python's round(x, n) for display values. */
function round(x: number, digits: number): number {
  return Number(x.toFixed(digits));
}

/** Python's `{x:.Nf}`. */
function fixed(x: number, digits: number): string {
  return x.toFixed(digits);
}

/** Python's `{x:g}`: six significant digits, trailing zeros stripped. */
export function pyG(x: number): string {
  if (!Number.isFinite(x)) return Number.isNaN(x) ? "nan" : x > 0 ? "inf" : "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0" : "0";
  const exp = Number(x.toExponential(5).split("e")[1]);
  if (exp >= -4 && exp < 6) return stripZeros(x.toFixed(Math.max(0, 5 - exp)));
  const [mant = "", e = ""] = x.toExponential(5).split("e");
  const n = Number(e);
  return `${stripZeros(mant)}e${n < 0 ? "-" : "+"}${String(Math.abs(n)).padStart(2, "0")}`;
}

function stripZeros(s: string): string {
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

/** Python's str.strip() with no argument. */
export function pyStrip(s: string): string {
  return s.replace(PY_STRIP_RE, "");
}

/** Python's str(): strings as-is, everything else as repr. */
function pyStr(v: Json | undefined): string {
  return typeof v === "string" ? v : pyRepr(v);
}

/** Python's repr() of a JSON value, for error text that names it. */
export function pyRepr(v: Json | undefined | unknown): string {
  if (v === undefined || v === null) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "number") return Number.isNaN(v) ? "nan" : v === Infinity ? "inf" : v === -Infinity ? "-inf" : String(v);
  if (typeof v === "string") {
    const q = v.includes("'") && !v.includes('"') ? '"' : "'";
    const body = v.replace(/[\\\n\r\t]|[\x00-\x1f\x7f]/g, (c) =>
      c === "\\" ? "\\\\" : c === "\n" ? "\\n" : c === "\r" ? "\\r" : c === "\t" ? "\\t" : `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`,
    ).replaceAll(q, `\\${q}`);
    return `${q}${body}${q}`;
  }
  if (Array.isArray(v)) return `[${v.map((x: unknown) => pyRepr(x)).join(", ")}]`;
  if (typeof v === "object") {
    return `{${Object.entries(v).map(([k, x]) => `${pyRepr(k)}: ${pyRepr(x)}`).join(", ")}}`;
  }
  return String(v);
}
