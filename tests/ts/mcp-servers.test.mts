// node --test tests/ts/mcp-servers.test.mts
//
// runtime/mcp-servers.json against the runtime tree it is projected with.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const RUNTIME = new URL("../../runtime/", import.meta.url).pathname;
const LIVE = "/home/jonathan/.claude/";
type Entry = { command?: string; args?: string[] };
const servers = JSON.parse(readFileSync(join(RUNTIME, "mcp-servers.json"), "utf8")) as Record<string, Entry>;

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g;

/** Package specifiers (neither `node:` nor a path) FILE and the files it imports by path reach. */
function packageImports(file: string, seen = new Set<string>()): string[] {
  if (seen.has(file)) return [];
  seen.add(file);
  const found: string[] = [];
  for (const [, spec] of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
    if (spec === undefined || spec.startsWith("node:")) continue;
    if (spec.startsWith(".") || spec.startsWith("/")) {
      const target = resolve(dirname(file), spec);
      if (existsSync(target)) found.push(...packageImports(target, seen));
    } else found.push(spec);
  }
  return found;
}

// The projected runtime tree carries no node_modules, so a bare `node` on its
// .mts cannot resolve a dependency; such a server must run as its package.
test("no entry runs node on a runtime .mts that imports a package", () => {
  for (const [name, cfg] of Object.entries(servers)) {
    for (const arg of [cfg.command ?? "", ...(cfg.args ?? [])].filter((a) => a.startsWith(LIVE) && a.endsWith(".mts"))) {
      const local = join(RUNTIME, arg.slice(LIVE.length));
      assert.ok(existsSync(local), `${name}: ${arg} is not in runtime/`);
      assert.deepEqual(packageImports(local), [], `${name} runs ${arg}, which needs packages the runtime tree lacks`);
    }
  }
});
