// node --test tests/ts/mcp-servers.test.mts
//
// runtime/mcp-servers.json against the runtime tree it is projected with.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const RUNTIME = new URL("../../runtime/", import.meta.url).pathname;
const LIVE = "/home/jonathan/.claude/";
type Entry = { command?: string; args?: string[] };
const servers = JSON.parse(readFileSync(join(RUNTIME, "mcp-servers.json"), "utf8")) as Record<string, Entry>;

const argv = (e: Entry): string[] => [e.command ?? "", ...(e.args ?? [])];

test("every path an entry names in the projection exists in runtime/", () => {
  for (const [name, entry] of Object.entries(servers)) {
    for (const arg of argv(entry).filter((a) => a.startsWith(LIVE))) {
      assert.ok(existsSync(join(RUNTIME, arg.slice(LIVE.length))), `${name}: ${arg} is not in runtime/`);
    }
  }
});

// The projection carries no node_modules, so a server there cannot resolve
// its packages: nixos-config builds runtime/mcps into binaries on PATH.
test("no entry launches a server from the projected mcps tree", () => {
  for (const [name, entry] of Object.entries(servers)) {
    const projected = argv(entry).filter((a) => a.startsWith(`${LIVE}mcps/`));
    assert.deepEqual(projected, [], `${name} runs a projected server; register its packaged binary`);
  }
});
