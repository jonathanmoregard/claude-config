// Local debounce proxy: the address that carries the cadence.
//
// Requests arrive at `http://<bind>:<port>/s/<slug>/<path>` and are forwarded
// to the registered upstream once that upstream's HOST has a free slot. Every
// client on this machine that points here shares one cadence, one budget and
// one cooldown, because they share the address rather than a parameter.
//
// A refusal is 429 with Retry-After: the guard said no for that long. Cost is
// weighed by bytes, request plus response, because the proxy cannot see that a
// body asked for 5000 rows. The upstream sees this proxy's honest User-Agent.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { type IRateLimiterMemoryExport, RateLimiterMemory, RateLimiterQueue, RateLimiterRes } from "rate-limiter-flexible";

import { load, resolve } from "./registry.mts";

// ~25 kB of traffic is one cost unit, roughly 50 rows.
const BYTES_PER_COST_UNIT = 25_000;
const USER_AGENT = "egress-sink/1.0 (local debounce proxy; automated but rate-limited)";
// `expect` too: Node answers 100-continue itself, and fetch refuses the header.
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailers", "transfer-encoding", "upgrade", "host", "content-length", "expect"]);

export const LIMIT_KEYS = ["min_interval_s", "window_s", "max_requests", "max_cost", "max_wait_s", "block_cooldown_s"] as const;
type Limits = Record<(typeof LIMIT_KEYS)[number], number>;
type Policy = { defaults?: Partial<Limits>; resources?: Record<string, Partial<Limits>> };

// Used when no policy file exists: an unmeasured host gets the cautious treatment.
const BUILTIN: Limits = { min_interval_s: 5, window_s: 3600, max_requests: 120, max_cost: 600, max_wait_s: 60, block_cooldown_s: 86400 };

function limitsFor(policyPath: string, host: string, sinkIntervalS: number): Limits {
  let doc: Policy = {};
  try {
    doc = JSON.parse(readFileSync(policyPath, "utf8")) as Policy;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const own = doc.resources && Object.hasOwn(doc.resources, host) ? doc.resources[host] : {};
  const l = { ...BUILTIN, ...doc.defaults, ...own };
  return { ...l, min_interval_s: Math.max(l.min_interval_s, sinkIntervalS) };
}

type Gate = { sig: string; cadence: RateLimiterQueue; requests: RateLimiterMemory; cost: RateLimiterMemory };
type Refusal = { reason: string; retryAfterS: number };

class Guard {
  private gates = new Map<string, Gate>();
  // Only ever written by block(), so any record for a host is a live cooldown.
  private cooldown = new RateLimiterMemory({ points: 1, duration: 1 });

  private stateFile: string;

  constructor(stateFile: string) {
    this.stateFile = stateFile;
    // Parsed JSON of unknown shape; restore() and the checks below validate it.
    let saved: IRateLimiterMemoryExport;
    try {
      saved = JSON.parse(readFileSync(stateFile, "utf8")) as IRateLimiterMemoryExport;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    // restore() skips what it cannot read without throwing; a cooldown it
    // dropped would let a host that pushed back be hit again, so refuse to start.
    const result = this.cooldown.restore(saved);
    const fault = result === undefined ? "not a version 1 dump"
      : !Array.isArray(saved.storage) ? "storage is not a list"
      : result.invalid > 0 ? `${result.invalid} invalid entries` : null;
    if (fault !== null) throw new Error(`${stateFile} is not a cooldown dump this proxy can restore (${fault}); fix or remove it`);
  }

  // Rebuilt when the host's limits change, so a policy edit applies without a restart.
  private gate(host: string, l: Limits): Gate {
    const sig = JSON.stringify(l);
    let g = this.gates.get(host);
    if (g?.sig !== sig) {
      const slot = new RateLimiterMemory({ points: 1, duration: l.min_interval_s });
      g = {
        sig,
        cadence: new RateLimiterQueue(slot, { maxQueueSize: Math.floor(l.max_wait_s / l.min_interval_s) }),
        requests: new RateLimiterMemory({ points: l.max_requests, duration: l.window_s }),
        cost: new RateLimiterMemory({ points: l.max_cost, duration: l.window_s }),
      };
      this.gates.set(host, g);
    }
    return g;
  }

  private async cooling(host: string): Promise<Refusal | undefined> {
    const res = await this.cooldown.get(host);
    return res ? { reason: "cooldown: the upstream pushed back", retryAfterS: Math.ceil(res.msBeforeNext / 1000) } : undefined;
  }

  // Resolves with the ms spent queued, or the refusal. A refused request keeps
  // nothing it consumed.
  async admit(host: string, l: Limits, units: number): Promise<number | Refusal> {
    const cool = await this.cooling(host);
    if (cool) return cool;
    const g = this.gate(host, l);
    const charges: [RateLimiterMemory, number, string][] = [[g.requests, 1, "request budget spent"], [g.cost, units, "cost budget spent"]];
    const refund = async (n: number) => { for (const [lim, pts] of charges.slice(0, n)) await lim.reward(host, pts); };
    for (const [i, [lim, pts, reason]] of charges.entries()) {
      try {
        await lim.consume(host, pts);
      } catch (rej) {
        if (!(rej instanceof RateLimiterRes)) throw rej;
        await refund(i + 1);
        return { reason, retryAfterS: Math.ceil(rej.msBeforeNext / 1000) };
      }
    }
    const t0 = Date.now();
    try {
      await g.cadence.removeTokens(1, host);
    } catch {
      await refund(charges.length);
      return { reason: "queue deeper than max_wait_s", retryAfterS: Math.ceil(l.max_wait_s) };
    }
    // A cooldown recorded while this request was queued cancels it.
    const late = await this.cooling(host);
    if (late) {
      await refund(charges.length);
      return late;
    }
    return Date.now() - t0;
  }

  async charge(host: string, l: Limits, units: number): Promise<void> {
    await this.gate(host, l).cost.penalty(host, units);
  }

  async block(host: string, seconds: number): Promise<void> {
    await this.cooldown.block(host, seconds);
    const tmp = `${this.stateFile}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(this.cooldown.dump()));
    renameSync(tmp, this.stateFile);
  }
}

function sendJson(res: ServerResponse, status: number, payload: object, headers: Record<string, string> = {}): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

async function handle(req: IncomingMessage, res: ServerResponse, configPath: string, policyPath: string, guard: Guard): Promise<void> {
  const doc = load(configPath);
  const url = new URL(req.url ?? "/", "http://sink");
  const [, s, slug, ...rest] = url.pathname.split("/");
  if (s !== "s" || !slug) {
    sendJson(res, 404, { error: "not a sink path", expected: "/s/<slug>/<upstream path>", registered: Object.keys(doc.sinks).sort() });
    return;
  }
  const found = resolve(doc, slug);
  if (!found) {
    sendJson(res, 404, { error: `no sink registered with slug ${JSON.stringify(slug)}`,
      hint: "register it: egress-sink add <upstream-url> --interval <seconds>" });
    return;
  }
  const [host, sink] = found;
  const upstream = `${sink.upstream_scheme}://${sink.netloc ?? host}/${rest.join("/")}${url.search}`;
  const limits = limitsFor(policyPath, host, sink.interval_s);
  const body = await readBody(req);
  const units = Math.max(1, Math.ceil(body.length / BYTES_PER_COST_UNIT));

  const admitted = await guard.admit(host, limits, units);
  if (typeof admitted !== "number") {
    sendJson(res, 429, {
      error: admitted.reason, resource: host, retry_after_s: admitted.retryAfterS,
      note: "Refused by the local egress guard. Wait Retry-After seconds. Do not point at the upstream " +
        "directly and do not raise the limit in code: widening happens in the egress policy file, deliberately.",
    }, { "retry-after": String(admitted.retryAfterS) });
    return;
  }

  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP.has(k) && v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  headers.set("user-agent", USER_AGENT);
  let upstreamRes: Response;
  let payload: Buffer;
  try {
    upstreamRes = await fetch(upstream, {
      method: req.method, headers, body: body.length ? new Uint8Array(body) : undefined, signal: AbortSignal.timeout(180_000),
    });
    payload = Buffer.from(await upstreamRes.arrayBuffer());
  } catch (e) {
    sendJson(res, 502, { error: "upstream unreachable", detail: String((e as Error).cause ?? e) });
    return;
  }
  if ([403, 429, 503].includes(upstreamRes.status)) await guard.block(host, limits.block_cooldown_s);
  const total = Math.max(1, Math.ceil((body.length + payload.length) / BYTES_PER_COST_UNIT));
  if (total > units) await guard.charge(host, limits, total - units);

  for (const [k, v] of upstreamRes.headers) {
    // fetch has already decoded the body, so its encoding and length no longer apply.
    if (!HOP_BY_HOP.has(k) && k !== "content-encoding") res.appendHeader(k, v);
  }
  res.setHeader("content-length", payload.length);
  res.setHeader("x-egress-sink-waited", (admitted / 1000).toFixed(3));
  res.writeHead(upstreamRes.status);
  res.end(payload);
}

export function serve(configPath: string, policyPath: string): void {
  const stateDir = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "egress-sink");
  mkdirSync(stateDir, { recursive: true });
  const guard = new Guard(join(stateDir, "cooldowns.json"));
  const doc = load(configPath);
  const server = createServer((req, res) => {
    handle(req, res, configPath, policyPath, guard).catch((e: unknown) => {
      // Fails closed: nothing was forwarded.
      if (!res.headersSent) sendJson(res, 500, { error: "egress-sink failed", detail: String(e) });
      else res.destroy();
    });
  });
  server.listen(doc.port, doc.bind, () => {
    const { port } = server.address() as AddressInfo;
    process.stderr.write(`[egress-sink] listening on http://${doc.bind}:${port} for ${Object.keys(doc.sinks).length} sink(s)\n`);
  });
}
