// node --test tests/ts/commit-status-settings.test.mts
// settings.json runs the commit-status hooks as
// /run/current-system/sw/bin/claude-<name>, and nixos-config installs one such
// bin per top-level entry <name>.mts of the package (all but server.mts). A
// reference with no entry file is a hook the guard `[ -x ] || exit 0` would
// skip in silence; an entry no reference runs is a hook nothing wires. So the
// two sets must be equal.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { PKG } from "./commit-status-fixtures.mts";

const SETTINGS = new URL("../../runtime/settings.json", import.meta.url).pathname;
const SYSTEM_BIN = /\/run\/current-system\/sw\/bin\/(claude-[A-Za-z0-9_-]+)/g;

test("settings.json runs exactly the package's hook entries from the system path", () => {
  const referenced = new Set([...readFileSync(SETTINGS, "utf8").matchAll(SYSTEM_BIN)].map((m) => m[1]));
  const entries = new Set(readdirSync(PKG)
    .filter((f) => f.endsWith(".mts") && f !== "server.mts")
    .map((f) => `claude-${f.slice(0, -".mts".length)}`));
  assert.ok(referenced.size > 0, "settings.json references no commit-status hook");
  assert.deepEqual([...referenced].sort(), [...entries].sort());
});
