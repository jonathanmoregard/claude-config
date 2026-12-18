// egress-guard: an MCP stdio server that is the global egress gate.
//
// Every outbound request against a rate-sensitive resource takes a slot here
// first. The gate lives in MCP server code and not in a PreToolUse hook on
// purpose: hooks do not reliably propagate to subagents, and a gate that must
// hold cannot be advisory. Hooks may observe and report; they may not be the
// thing that says no.
//
// The enforced cadence is a FLOOR: the strictest interval any participant has
// declared, never the caller's own. Budgets are cost-weighted and refuse on
// exhaustion; they never sleep and never degrade to a warning. Cooldowns refuse
// with time remaining. There is no override argument on any tool: widening a
// limit means editing egress-policy.json next to this file.
//
// The limiter (limiter.mts) shares its state directory and per-resource flock
// with the Python egress-sink proxy (runtime/egress_guard), so both count
// against one cadence and one budget.
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import * as z from "zod/v4";

import { EgressGuard, EgressGuardError, InvalidArgument, MIN_DRAIN_TIMEOUT_S, pyStrip } from "./limiter.mts";

const POLICY_PATH = fileURLToPath(new URL("egress-policy.json", import.meta.url));

/** Fresh guard per call, so EGRESS_GUARD_* and policy edits apply without a restart. */
function envGuard(): EgressGuard {
  return new EgressGuard({
    stateDir: process.env["EGRESS_GUARD_STATE"],
    policyPath: process.env["EGRESS_GUARD_POLICY"] || POLICY_PATH,
  });
}

export interface Deps { guard?: () => EgressGuard }

const RESOURCE = "Blast-radius unit.";

const TOOLS = {
  acquire: {
    description:
      "Take one slot against a rate-sensitive resource. Call this IMMEDIATELY BEFORE every outbound request — "
      + "including one-off diagnostic probes, retries and health checks, not just the main crawl. The aggregate "
      + "is what gets you blocked, so nothing is exempt.\n\n"
      + "Blocks until the shared cadence allows the request, then returns the grant. The cadence is a FLOOR: the "
      + "strictest interval any participant has declared, enforced across every process on this machine. Passing "
      + "a smaller `min_interval_s` than the current floor does not speed anything up.\n\n"
      + "Returns an error instead of a grant when:\n"
      + " - the resource is in cooldown (a host pushed back) — wait it out, do not retry sooner, do not change "
      + "User-Agent or route around it;\n"
      + " - the rolling-window request or cost budget is spent;\n"
      + " - the queue is deeper than the policy's max_wait_s.\n\n"
      + "There is no override. If a limit is genuinely wrong, edit egress-policy.json.",
    inputSchema: z.strictObject({
      resource: z.string().describe(
        "Blast-radius unit, normally the host (e.g. 'forum.effectivealtruism.org'). Everything sharing a rate "
        + "limit must share one id."),
      cost: z.number().optional().describe(
        "Weight of this request in budget units, default 1. Roughly one unit per 50 rows requested: a `limit: 50` "
        + "query is 1, a `limit: 5000` query is 100. Estimate up when unsure."),
      min_interval_s: z.number().optional().describe(
        "Seconds between requests this caller considers safe. Only ever raises the shared floor; a value below "
        + "the current floor is ignored."),
    }),
  },
  declare: {
    description:
      "Register a resource and ratchet its floor cadence up before first contact. Returns the effective floor, "
      + "which may be stricter than what you declared — a slower participant or the policy file wins. Declaring "
      + "can never make the shared schedule faster.",
    inputSchema: z.strictObject({
      resource: z.string().describe(RESOURCE),
      min_interval_s: z.number().describe(
        "Minimum seconds between requests. Start from the host's published crawl-delay and go slower, not faster."),
      description: z.string().optional().describe("What this resource is and why we are touching it."),
      expected_requests: z.number().int().optional().describe(
        "Blast radius: total requests this job expects to make. Estimate it before starting — 'more than I said' "
        + "is only observable if you said a number."),
      expected_cost: z.number().optional().describe(
        "Total cost units expected. One unit is roughly 50 rows, so count expensive queries at their real weight."),
      ceiling_requests: z.number().int().optional().describe("The number this job must not exceed."),
      pushback: z.string().optional().describe(
        "What this resource's pushback looks like (403 interstitial, 429, quota mail, bounce), so it is "
        + "recognised rather than retried through."),
    }),
  },
  record_preflight: {
    description:
      "Record that bounded-sample invariant checks PASSED for a resource, unlocking a wider run. Prove the things "
      + "that silently corrupt a bulk job on a small sample first: a short page mid-run is not end-of-data, offset "
      + "caps, server totals that over-count, empty windows, duplicates at boundaries. A preflight containing any "
      + "failing check is refused rather than stored.",
    inputSchema: z.strictObject({
      resource: z.string().describe(RESOURCE),
      checks: z.array(z.object({ name: z.string(), passed: z.boolean() }))
        .describe("The invariants proved, as {name, passed} objects."),
      sample_requests: z.number().int().optional().describe("How many requests the bounded sample cost."),
    }),
  },
  status: {
    description:
      "Report the current floor, cooldown and rolling-window budget consumption for a resource, without taking a "
      + "slot. Safe to poll.",
    inputSchema: z.strictObject({ resource: z.string().describe(RESOURCE) }),
  },
  record_block: {
    description:
      "Record that a host pushed back (bot challenge, 403, 429, ban). Every caller is refused until the cooldown "
      + "lapses. Call this the moment pushback is observed, before doing anything else.\n\n"
      + "Default cooldown is a next-day retry. Cooldowns only extend, never shorten. This is the sanctioned "
      + "response to a block; changing User-Agent, proxying around it or solving the challenge is not.",
    inputSchema: z.strictObject({
      resource: z.string().describe(RESOURCE),
      reason: z.string().describe("What the host did, verbatim where possible."),
      cooldown_s: z.number().optional().describe(
        "Seconds to refuse for. Omit for the policy default (next-day retry). A shorter value than the cooldown "
        + "already in force is ignored."),
    }),
  },
} as const;

function requireResource(resource: string): string {
  const stripped = pyStrip(resource);
  if (!stripped) {
    throw new InvalidArgument(
      "argument `resource` is required and must be a non-empty string (a host, API name or other blast-radius unit).");
  }
  return stripped;
}

const dump = (v: unknown): string => JSON.stringify(v, null, 2);

// Calls in flight, so stdin EOF waits for them instead of dropping their answers.
let inFlight = 0;
const settled: (() => void)[] = [];

/**
 * Run one tool body. A refusal is an error result, never a plain-text note: a
 * gate whose "no" looks like ordinary output invites the model to read past it.
 * Anything unexpected fails closed as a refusal.
 */
async function run(body: () => Promise<string>): Promise<CallToolResult> {
  inFlight++;
  try {
    return { content: [{ type: "text", text: await body() }] };
  } catch (err) {
    let msg: string;
    if (err instanceof EgressGuardError) msg = `[egress-guard] REFUSED: ${err.message}`;
    else if (err instanceof InvalidArgument || err instanceof TypeError) msg = `[egress-guard] bad request: ${err.message}`;
    else {
      const e = err instanceof Error ? err : new Error(String(err));
      msg = `[egress-guard] REFUSED: gate malfunctioned (${e.name}: ${e.message}). `
        + "Treat this as a refusal; do not proceed with the request.";
    }
    return { isError: true, content: [{ type: "text", text: msg }] };
  } finally {
    inFlight--;
    if (inFlight === 0) for (const done of settled.splice(0)) done();
  }
}

export function createServer(deps: Deps = {}): McpServer {
  const guard = deps.guard ?? envGuard;
  const server = new McpServer({ name: "egress-guard", version: "2.0.0" });

  // An acquire parked waiting for its slot is deliberately NOT interrupted on
  // cancel: the slot is already reserved and the schedule is shared. The SDK
  // drops the answer to a cancelled request.
  server.registerTool("acquire", TOOLS.acquire, (args) => run(async () => {
    const resource = requireResource(args.resource);
    const grant = await guard().acquire(resource, args.cost ?? 1.0, args.min_interval_s);
    return dump({ ...grant, granted: true });
  }));

  server.registerTool("declare", TOOLS.declare, (args) => run(async () => {
    const resource = requireResource(args.resource);
    const floor = await guard().declare(resource, args.min_interval_s, {
      expected_requests: args.expected_requests,
      expected_cost: args.expected_cost,
      ceiling_requests: args.ceiling_requests,
      pushback: args.pushback,
      description: args.description,
    });
    return dump({
      resource,
      declared_s: args.min_interval_s,
      floor_s: floor,
      note: "floor is the strictest interval declared by any participant; it can be raised here but never lowered",
    });
  }));

  server.registerTool("record_preflight", TOOLS.record_preflight, (args) => run(async () => {
    const resource = requireResource(args.resource);
    if (args.checks.length === 0) {
      throw new InvalidArgument(
        "argument `checks` must be a non-empty list of {name, passed} objects — "
        + "name the invariants you actually proved on the bounded sample.");
    }
    const record = await guard().recordPreflight(resource, args.checks, Math.trunc(args.sample_requests ?? 0));
    return dump({
      resource,
      preflight: record,
      note: "recorded. A preflight with any failing check is refused rather than stored — fix the invariant, "
        + "then record it.",
    });
  }));

  server.registerTool("status", TOOLS.status, (args) => run(async () => dump(guard().status(requireResource(args.resource)))));

  server.registerTool("record_block", TOOLS.record_block, (args) => run(async () => {
    const resource = requireResource(args.resource);
    const reason = pyStrip(args.reason);
    if (!reason) throw new InvalidArgument("argument `reason` is required for record_block.");
    const g = guard();
    const until = await g.recordBlock(resource, reason, args.cooldown_s);
    return dump({
      resource,
      cooldown_until: until,
      cooldown_remaining_s: g.status(resource).cooldown_remaining_s,
      reason,
      note: "every caller is refused until the cooldown lapses. Recovery is a retry scheduled for after that "
        + "timestamp — not an escalating ladder, not a slower retry now, and never an identity change.",
    });
  }));

  return server;
}

/** Long enough to outlast the deepest wait the policy permits. */
function drainTimeoutS(g: EgressGuard): number {
  try {
    const doc = g.loadPolicy();
    const asWait = (v: unknown): number => {
      const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
      if (Number.isNaN(n)) throw new TypeError(`max_wait_s ${String(v)} is not a number`);
      return n;
    };
    const waits = [asWait(doc.defaults["max_wait_s"] || 0)];
    for (const o of Object.values(doc.resources)) {
      if (typeof o === "object" && o !== null && !Array.isArray(o) && Object.hasOwn(o, "max_wait_s")) waits.push(asWait(o["max_wait_s"]));
    }
    return Math.max(MIN_DRAIN_TIMEOUT_S, Math.max(...waits) + 30.0);
  } catch {
    return MIN_DRAIN_TIMEOUT_S;
  }
}

/**
 * Stdin as the transport reads it, with end-of-file held back until every
 * call in flight has answered (or the drain timeout passes). A client that
 * writes a call and closes stdin still gets the grant whose slot and budget
 * were already debited. Past the timeout the process exits.
 */
function drainingStdin(): PassThrough {
  const input = new PassThrough();
  process.stdin.pipe(input, { end: false });
  let ended = false;
  const finish = (): void => {
    if (ended) return;
    ended = true;
    const deadline = setTimeout(() => {
      input.end();
      process.exit(0);
    }, drainTimeoutS(envGuard()) * 1000);
    deadline.unref();
    const close = (): void => { setImmediate(() => { clearTimeout(deadline); input.end(); }); };
    if (inFlight === 0) close();
    else settled.push(close);
  };
  process.stdin.once("end", finish);
  process.stdin.once("close", finish);
  return input;
}

if (import.meta.main) {
  serveStdio(() => createServer(), { transport: new StdioServerTransport(drainingStdin(), process.stdout) });
}
