// node --test tests/ts/egress-sink.test.mts
//
// The egress-sink proxy as a real child process in front of a stub upstream on
// an ephemeral port. Nothing here reaches the internet.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";

import { LIMIT_KEYS } from "../../runtime/egress-sink/proxy.mts";
import { normalizeHost } from "../../runtime/egress-sink/registry.mts";

const RUNTIME = new URL("../../runtime/", import.meta.url).pathname;
const SERVER = join(RUNTIME, "egress-sink", "server.mts");
const BIN = join(RUNTIME, "bin", "egress-sink");

const PERMISSIVE = {
  min_interval_s: 0.01,
  window_s: 3600,
  max_requests: 100_000,
  max_cost: 1e9,
  max_wait_s: 60,
  block_cooldown_s: 3600,
};

type Hit = { at: number; ua: string | undefined; url: string | undefined };
type Stub = { port: number; hits: Hit[]; status: number; body: Buffer };

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

async function stub(): Promise<Stub> {
  const s: Stub = { port: 0, hits: [], status: 200, body: Buffer.from('{"ok":true}') };
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      s.hits.push({ at: Date.now(), ua: req.headers["user-agent"], url: req.url });
      res.writeHead(s.status, { "content-type": "application/json" });
      res.end(s.body);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  s.port = (server.address() as AddressInfo).port;
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return s;
}

type Setup = { dir: string; config: string; policy: string; state: string };

function setup(upstreamPort: number, intervalS: number, limits: Partial<typeof PERMISSIVE> = {}): Setup {
  const dir = mkdtempSync(join(tmpdir(), "egress-sink-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "sinks.json");
  const policy = join(dir, "policy.json");
  const state = join(dir, "state");
  writeFileSync(config, JSON.stringify({
    bind: "127.0.0.1",
    port: 0,
    sinks: {
      "127.0.0.1": {
        slug: "stub", upstream_scheme: "http", interval_s: intervalS, note: "",
        netloc: `127.0.0.1:${upstreamPort}`,
      },
    },
  }));
  writeFileSync(policy, JSON.stringify({ defaults: { ...PERMISSIVE, ...limits }, resources: {} }));
  return { dir, config, policy, state };
}

type Proxy = { url: string; stop(): Promise<void> };

async function startProxy(s: Setup): Promise<Proxy> {
  const child: ChildProcess = spawn(process.execPath,
    [SERVER, "serve", "--config", s.config, "--policy", s.policy],
    { env: { ...process.env, XDG_STATE_HOME: s.state }, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  const url = await new Promise<string>((resolve, reject) => {
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      const m = /listening on (http:\/\/\S+)/.exec(stderr);
      if (m) resolve(m[1]!);
    });
    child.on("exit", (code) => reject(new Error(`proxy exited ${code}: ${stderr}`)));
  });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await once(child, "exit");
  };
  cleanups.push(stop);
  return { url, stop };
}

async function get(url: string, init: RequestInit = {}): Promise<{ status: number; headers: Headers; body: string; ms: number }> {
  const t0 = Date.now();
  const r = await fetch(url, init);
  const body = await r.text();
  return { status: r.status, headers: r.headers, body, ms: Date.now() - t0 };
}

function retryAfter(r: { headers: Headers }): number {
  const raw = r.headers.get("retry-after");
  assert.ok(raw !== null, "a refusal must carry Retry-After");
  assert.match(raw, /^\d+$/, "Retry-After is whole seconds");
  return Number(raw);
}

// -- cadence ----------------------------------------------------------------

test("a second quick request is delayed by the sink interval, not refused", async () => {
  const up = await stub();
  const p = await startProxy(setup(up.port, 1.0));
  const a = await get(`${p.url}/s/stub/x`);
  const b = await get(`${p.url}/s/stub/x`);
  assert.deepEqual([a.status, b.status], [200, 200]);
  const gap = up.hits[1]!.at - up.hits[0]!.at;
  assert.ok(gap >= 950 && gap < 2500, `upstream saw the requests ${gap}ms apart, want ~1000`);
  assert.ok(Number(b.headers.get("x-egress-sink-waited")) >= 0.9, "the wait is reported");
});

test("the policy minimum interval is a floor under the sink's own", async () => {
  const up = await stub();
  const p = await startProxy(setup(up.port, 0.01, { min_interval_s: 1.0 }));
  await get(`${p.url}/s/stub/x`);
  await get(`${p.url}/s/stub/x`);
  const gap = up.hits[1]!.at - up.hits[0]!.at;
  assert.ok(gap >= 950, `upstream saw the requests ${gap}ms apart, want ~1000`);
});

test("a queue deeper than max_wait_s is refused at once with 429, reserving nothing", async () => {
  const up = await stub();
  // interval 2s, max_wait 2s: one request may wait, a third is over the ceiling.
  const p = await startProxy(setup(up.port, 2.0, { max_wait_s: 2, max_requests: 3 }));
  const t0 = Date.now();
  const results = await Promise.all([0, 1, 2].map(async () => {
    const r = await get(`${p.url}/s/stub/x`);
    return { ...r, done: Date.now() - t0 };
  }));
  const refused = results.filter((r) => r.status === 429);
  assert.equal(refused.length, 1, `statuses ${results.map((r) => r.status)}`);
  assert.ok(refused[0]!.done < 1000, `the refusal took ${refused[0]!.done}ms; it must not wait`);
  assert.ok(retryAfter(refused[0]!) >= 1);
  assert.equal(up.hits.length, 2);
  assert.equal((await get(`${p.url}/s/stub/x`)).status, 200, "the refused request kept no budget");
});

// -- budgets ----------------------------------------------------------------

test("a spent request budget is 429 with Retry-After until the window rolls", async () => {
  const up = await stub();
  const p = await startProxy(setup(up.port, 0.01, { max_requests: 2, window_s: 30 }));
  assert.equal((await get(`${p.url}/s/stub/x`)).status, 200);
  assert.equal((await get(`${p.url}/s/stub/x`)).status, 200);
  const r = await get(`${p.url}/s/stub/x`);
  assert.equal(r.status, 429);
  const s = retryAfter(r);
  assert.ok(s >= 29 && s <= 30, `Retry-After ${s}, want ceil of the window's remainder`);
  assert.equal(up.hits.length, 2, "the refused request never reached the upstream");
});

test("response bytes are charged to the cost budget", async () => {
  const up = await stub();
  up.body = Buffer.alloc(60_000, "x"); // 3 cost units of 25 kB
  const p = await startProxy(setup(up.port, 0.01, { max_cost: 3, window_s: 30 }));
  assert.equal((await get(`${p.url}/s/stub/x`)).status, 200);
  const r = await get(`${p.url}/s/stub/x`);
  assert.equal(r.status, 429, "the first response spent the whole cost budget");
  retryAfter(r);
  assert.equal(up.hits.length, 1);
});

// -- pushback ----------------------------------------------------------------

async function pushback(p: Proxy, up: Stub): Promise<void> {
  up.status = 429;
  const first = await get(`${p.url}/s/stub/x`);
  assert.equal(first.status, 429, "the upstream's own answer is passed through");
  up.status = 200;
}

test("upstream pushback puts the host in cooldown for every later client", async () => {
  const up = await stub();
  const p = await startProxy(setup(up.port, 0.01, { block_cooldown_s: 3600 }));
  await pushback(p, up);
  const r = await get(`${p.url}/s/stub/x`);
  assert.equal(r.status, 429);
  const s = retryAfter(r);
  assert.ok(s >= 3599 && s <= 3600, `Retry-After ${s}, want ~block_cooldown_s`);
  assert.equal(up.hits.length, 1, "nothing reached the upstream during the cooldown");
});

test("a cooldown survives a proxy restart", async () => {
  const up = await stub();
  const s = setup(up.port, 0.01, { block_cooldown_s: 3600 });
  const first = await startProxy(s);
  await pushback(first, up);
  await first.stop();
  const second = await startProxy(s);
  const r = await get(`${second.url}/s/stub/x`);
  assert.equal(r.status, 429);
  const after = retryAfter(r);
  assert.ok(after >= 3590 && after <= 3600, `Retry-After ${after} after restart`);
  assert.equal(up.hits.length, 1);
});

test("a cooldowns file the limiter cannot restore stops the proxy from starting", async () => {
  const up = await stub();
  const until = Date.now() + 3600_000;
  for (const saved of [
    {},
    { version: 2, dumpedAt: 0, storage: [{ key: "127.0.0.1", value: 1, expiresAt: until }] },
    { version: 1, dumpedAt: 0, storage: { "127.0.0.1": { value: 1, expiresAt: until } } },
    { version: 1, dumpedAt: 0, storage: [{ key: "127.0.0.1", value: "1", expiresAt: until }] },
  ]) {
    const s = setup(up.port, 0.01);
    mkdirSync(join(s.state, "egress-sink"), { recursive: true });
    writeFileSync(join(s.state, "egress-sink", "cooldowns.json"), JSON.stringify(saved));
    await assert.rejects(startProxy(s), /cooldowns\.json/, `started with ${JSON.stringify(saved)}`);
  }
  assert.equal(up.hits.length, 0);
});

// -- routing and forwarding ----------------------------------------------------

test("a path outside /s/ is a 404 that names the expected shape", async () => {
  const up = await stub();
  const p = await startProxy(setup(up.port, 0.01));
  const r = await get(`${p.url}/elsewhere`);
  assert.equal(r.status, 404);
  assert.equal(JSON.parse(r.body).expected, "/s/<slug>/<upstream path>");
  assert.equal(up.hits.length, 0);
});

test("an unknown slug is a 404 naming the CLI", async () => {
  const up = await stub();
  const p = await startProxy(setup(up.port, 0.01));
  const r = await get(`${p.url}/s/nope/thing`);
  assert.equal(r.status, 404);
  assert.match(JSON.parse(r.body).hint, /egress-sink add/);
  assert.equal(up.hits.length, 0);
});

test("the upstream sees the path, the query and the proxy's honest User-Agent", async () => {
  const up = await stub();
  const p = await startProxy(setup(up.port, 0.01));
  const r = await get(`${p.url}/s/stub/a/b?x=1`, { headers: { "user-agent": "Mozilla/5.0 disguise" } });
  assert.equal(r.status, 200);
  assert.equal(up.hits[0]!.url, "/a/b?x=1");
  assert.match(up.hits[0]!.ua ?? "", /^egress-sink\//);
});

test("an unreachable upstream is a 502", async () => {
  const closed = createServer();
  closed.listen(0, "127.0.0.1");
  await once(closed, "listening");
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>((r) => closed.close(() => r()));
  const p = await startProxy(setup(port, 0.01));
  const r = await get(`${p.url}/s/stub/x`);
  assert.equal(r.status, 502);
  assert.equal(JSON.parse(r.body).error, "upstream unreachable");
});

// -- registry and CLI ----------------------------------------------------------

test("host spelling variants normalise to one bare host", () => {
  for (const [given, want] of [
    ["https://api.example.com/v1/things?x=1", "api.example.com"],
    ["http://www.example.com", "example.com"],
    ["example.com:8443/path", "example.com"],
    ["HTTPS://API.Example.COM", "api.example.com"],
  ] as const) assert.equal(normalizeHost(given), want);
});

function cli(config: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const env = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}` };
  const r = spawnSync(BIN, ["--config", config, ...args], { encoding: "utf8", env });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function tmpConfig(): string {
  const dir = mkdtempSync(join(tmpdir(), "egress-sink-cli-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });
  return join(dir, "sinks.json");
}

test("add prints the proxy URL and the interval, never the upstream", () => {
  const r = cli(tmpConfig(), "add", "https://api.example.com", "--interval", "7");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /http:\/\/127\.0\.0\.1:9464\/s\/api-example-com/);
  assert.match(r.stdout, /7s/);
  assert.ok(!r.stdout.includes("api.example.com"), "the upstream must not be pasteable out of stdout");
});

test("an interval only ratchets stricter", () => {
  const cfg = tmpConfig();
  cli(cfg, "add", "https://example.com", "--interval", "2");
  assert.match(cli(cfg, "add", "https://example.com", "--interval", "10").stdout, /10s/);
  const faster = cli(cfg, "add", "https://example.com", "--interval", "0.1");
  assert.match(faster.stdout, /10s/, "a faster re-registration is ignored");
  assert.match(faster.stderr, /IGNORED/);
});

test("spelling variants share one sink", () => {
  const cfg = tmpConfig();
  const a = cli(cfg, "add", "https://example.com/graphql", "--interval", "5");
  const b = cli(cfg, "add", "https://www.example.com/other", "--interval", "5");
  assert.match(b.stdout, /already registered/);
  assert.equal(a.stdout.trim().split("\n").at(-1), b.stdout.trim().split("\n").at(-1));
  assert.equal(Object.keys(JSON.parse(readFileSync(cfg, "utf8")).sinks).join(), "example.com");
  assert.equal(cli(cfg, "list").stdout.trim().split("\n").length, 1);
});

test("a non-positive interval is a usage error", () => {
  assert.equal(cli(tmpConfig(), "add", "https://example.com", "--interval", "0").status, 2);
});

// -- shipped files -------------------------------------------------------------

test("the shipped policy names only limits the proxy enforces", () => {
  const doc = JSON.parse(readFileSync(join(RUNTIME, "egress-sink", "egress-policy.json"), "utf8")) as {
    defaults: Record<string, unknown>; resources: Record<string, Record<string, unknown>>;
  };
  const sections = [doc.defaults, ...Object.values(doc.resources)];
  for (const section of sections) {
    for (const key of Object.keys(section).filter((k) => !k.startsWith("_"))) {
      assert.ok((LIMIT_KEYS as readonly string[]).includes(key), `${key} is in the policy but nothing enforces it`);
    }
  }
  for (const key of LIMIT_KEYS) assert.equal(typeof doc.defaults[key], "number", `defaults.${key}`);
});

test("the proxy's dependency pins equal the root versions these tests resolve", () => {
  const own = JSON.parse(readFileSync(join(RUNTIME, "egress-sink", "package.json"), "utf8")) as { dependencies: Record<string, string> };
  const root = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { devDependencies: Record<string, string> };
  for (const [name, version] of Object.entries(own.dependencies)) {
    assert.equal(root.devDependencies[name], version, name);
  }
});
