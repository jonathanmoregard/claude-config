#!/usr/bin/env node
// Register a debounced sink and get back the URL your code should use.
//
// `add` prints the proxy URL, never the upstream: its output is pasted into
// code, and the upstream is the one string that must not end up there.
import { parseArgs } from "node:util";

import { add, DEFAULT_CONFIG, load, proxyUrl } from "./registry.mts";

const USAGE = `usage: egress-sink [--config PATH] <command>

  add <upstream> [--interval SECONDS] [--note TEXT]
        register a sink and print the URL to use. --interval is the minimum
        seconds between requests: investigate the host's published limit
        first. It only ever ratchets stricter. --note says where it came from.
  list  show registered sinks
  serve [--policy PATH]
        run the proxy in the foreground

--config defaults to ${DEFAULT_CONFIG}.
`;

async function main(argv: string[]): Promise<number> {
  const { values: o, positionals: [cmd, ...rest] } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string", default: DEFAULT_CONFIG },
      interval: { type: "string" },
      note: { type: "string", default: "" },
      policy: { type: "string", default: new URL("./egress-policy.json", import.meta.url).pathname },
      help: { type: "boolean", short: "h" },
    },
  });
  if (o.help || !cmd) {
    process.stdout.write(USAGE);
    return o.help ? 0 : 2;
  }
  if (cmd === "add" && rest.length === 1) {
    const interval = o.interval === undefined ? undefined : Number(o.interval);
    const r = add(o.config, rest[0]!, interval, o.note);
    console.log(`${r.isNew ? "registered" : "already registered"}; effective interval ${r.interval}s`);
    console.log(r.url);
    if (!r.isNew && interval !== undefined && interval < r.interval) {
      console.error(`note: ${interval}s was IGNORED — intervals only ever get stricter`);
    }
    console.error("\nUse this URL as the default constant in your client code. Do not keep the upstream " +
      "URL anywhere in the repo; `lint-direct-egress` fails on it.");
    return 0;
  }
  if (cmd === "list" && rest.length === 0) {
    const doc = load(o.config);
    const hosts = Object.keys(doc.sinks).sort();
    if (!hosts.length) console.log("no sinks registered");
    for (const h of hosts) {
      const s = doc.sinks[h]!;
      console.log(`${proxyUrl(doc, h)}  ${s.interval_s}s  ${h}${s.note ? `  # ${s.note}` : ""}`);
    }
    return 0;
  }
  if (cmd === "serve" && rest.length === 0) {
    // Imported here so add and list run where the proxy's dependencies are not installed.
    const { serve } = await import("./proxy.mts");
    serve(o.config, o.policy);
    return -1;
  }
  process.stderr.write(USAGE);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => { if (code >= 0) process.exitCode = code; },
  (e: unknown) => { console.error(`egress-sink: ${(e as Error).message}`); process.exitCode = 2; },
);
