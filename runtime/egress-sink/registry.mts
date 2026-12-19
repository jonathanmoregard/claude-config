// Registry of debounced sinks: local URLs that front a rate-sensitive upstream.
//
// Sinks are keyed by normalised upstream HOST, never by slug or full URL, so
// `example.com`, `www.example.com` and `example.com/v2/thing` share one sink.
// Re-registering a host RATCHETS to the stricter interval; it never loosens,
// because "register it again, faster" would recreate the knob.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_CONFIG = join(homedir(), ".claude", "egress-sinks.json");

// Slower than any documented crawl-delay we have seen: an unmeasured host is
// an unknown one.
const FALLBACK_INTERVAL_S = 5;

export type Sink = {
  slug: string;
  upstream_scheme: string;
  interval_s: number;
  note?: string;
  // A non-default port (a local stub, an internal service). The limiter stays
  // keyed by the bare host, so variants cannot each acquire their own budget.
  netloc?: string;
};

export type Doc = { bind: string; port: number; sinks: Record<string, Sink> };

function parse(urlOrHost: string): URL {
  const raw = urlOrHost.trim();
  if (!raw) throw new Error("empty upstream");
  try {
    return new URL(raw.includes("//") ? raw : `https://${raw}`);
  } catch {
    throw new Error(`cannot parse a host out of ${JSON.stringify(urlOrHost)}`);
  }
}

export function normalizeHost(urlOrHost: string): string {
  const host = parse(urlOrHost).hostname.toLowerCase();
  return host.startsWith("www.") ? host.slice(4) : host;
}

export function load(path: string): Doc {
  let doc: Partial<Doc> = {};
  try {
    doc = JSON.parse(readFileSync(path, "utf8")) as Partial<Doc>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`sink config ${path} is unreadable: ${e}`);
  }
  return { bind: doc.bind ?? "127.0.0.1", port: doc.port ?? 9464, sinks: doc.sinks ?? {} };
}

export function resolve(doc: Doc, slug: string): [string, Sink] | undefined {
  return Object.entries(doc.sinks).find(([, s]) => s.slug === slug);
}

export function proxyUrl(doc: Doc, host: string): string {
  return `http://${doc.bind}:${doc.port}/s/${doc.sinks[host]!.slug}`;
}

export function add(path: string, upstream: string, intervalS: number | undefined, note: string):
    { url: string; interval: number; isNew: boolean } {
  const host = normalizeHost(upstream);
  const requested = intervalS ?? FALLBACK_INTERVAL_S;
  if (!(requested > 0) || !Number.isFinite(requested)) throw new Error("interval must be a positive number");
  const doc = load(path);
  const existing = doc.sinks[host];
  if (existing) {
    existing.interval_s = Math.max(existing.interval_s, requested);
    if (note) existing.note = note;
  } else {
    const scheme = parse(upstream).protocol.replace(/:$/, "");
    doc.sinks[host] = { slug: host.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""), upstream_scheme: scheme, interval_s: requested, note };
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
  renameSync(tmp, path);
  return { url: proxyUrl(doc, host), interval: doc.sinks[host]!.interval_s, isNew: !existing };
}
