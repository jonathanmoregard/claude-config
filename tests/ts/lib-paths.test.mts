// node --test tests/ts/lib-paths.test.mts
// lib/paths.mts (containment, the canonical broker path), lib/verify-binds.sh
// and lib/config.mts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import * as z from "zod";

import { loadConfig } from "../../runtime/mcps/lib/config.mts";
import { canonical, isInside, resolveNearest, VERIFY_BINDS, verifyBindsArgs } from "../../runtime/mcps/lib/paths.mts";
import { run } from "../../runtime/mcps/lib/run.mts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "lib-paths-")));
after(() => rmSync(home, { recursive: true, force: true }));
for (const d of ["Repos/app/src", "Repos/bare.git", "Repos/app/.git/hooks", "worktrees/w", "elsewhere/x"]) {
  mkdirSync(join(home, d), { recursive: true });
}
writeFileSync(join(home, "Repos/bare.git/HEAD"), "ref: refs/heads/main\n");
writeFileSync(join(home, "Repos/app/file.txt"), "x");
symlinkSync(join(home, "elsewhere"), join(home, "Repos/link"));
symlinkSync(join(home, "Repos/app"), join(home, "Repos/applink"));

const ident = (p: string): string => {
  const st = statSync(p, { bigint: true });
  return `${st.dev}:${st.ino}`;
};

test("isInside: strictly below the root, never a sibling sharing its prefix", () => {
  assert.equal(isInside("/a/b", "/a/b/c"), true);
  assert.equal(isInside("/a/b", "/a/b"), false);
  assert.equal(isInside("/a/b", "/a/bc"), false);
  assert.equal(isInside("/a/b", "/a"), false);
});

test("resolveNearest: a path not there yet resolves through its nearest existing ancestor", () => {
  assert.equal(resolveNearest(join(home, "Repos/link/new/deeper")), join(home, "elsewhere/new/deeper"));
  assert.equal(resolveNearest(join(home, "Repos/app")), join(home, "Repos/app"));
});

test("canonical: a directory under ~/Repos or ~/worktrees, with its dev:ino", () => {
  assert.deepEqual(canonical(join(home, "Repos/app"), home), { path: join(home, "Repos/app"), ident: ident(join(home, "Repos/app")) });
  assert.equal(canonical(join(home, "worktrees/w"), home).path, join(home, "worktrees/w"));
  assert.equal(canonical(join(home, "Repos/applink/src"), home).path, join(home, "Repos/app/src"), "a symlinked parent resolves");
  assert.equal(canonical(join(home, "Repos/app/file.txt"), home, { kind: "file" }).path, join(home, "Repos/app/file.txt"));
});

test("canonical: refuses what a bind mount must never get", () => {
  const refused: Array<[unknown, RegExp, object?]> = [
    ["Repos/app", /absolute/],
    [`${home}/Repos/app/../app`, /absolute/],
    [7, /absolute/],
    [join(home, "Repos/missing"), /does not exist/],
    [join(home, "Repos/applink"), /symlink/],
    [join(home, "Repos/app/file.txt"), /not a directory/],
    [join(home, "Repos/app"), /not a file/, { kind: "file" }],
    [join(home, "elsewhere/x"), /not inside/],
    [join(home, "Repos"), /not inside/],
    [join(home, "Repos/link/x"), /not inside/],
    [join(home, "Repos/app/.git/hooks"), /git directory/],
    [join(home, "Repos/bare.git"), /git directory/],
  ];
  for (const [raw, why, opts] of refused) assert.throws(() => canonical(raw, home, opts), why, String(raw));
  mkdirSync(join(home, "Repos/sp ace"));
  assert.throws(() => canonical(join(home, "Repos/sp ace"), home), /characters/);
});

test("canonical: a git directory is allowed when asked for", () => {
  assert.equal(canonical(join(home, "Repos/bare.git"), home, { gitOk: true }).path, join(home, "Repos/bare.git"));
});

test("verify-binds.sh: runs the command only while every path is still the inode that was checked", async () => {
  const app = canonical(join(home, "Repos/app"), home);
  const w = canonical(join(home, "worktrees/w"), home);
  const stat = ["/run/current-system/sw/bin/stat", "/usr/bin/stat"].find((p) => existsSync(p))!;
  const echo = [process.execPath, "-e", "console.log('ran')"];
  const ran = await run("/bin/sh", [VERIFY_BINDS, ...verifyBindsArgs(stat, [app, w]), ...echo]);
  assert.deepEqual([ran.exitCode, ran.stdout], [0, "ran\n"]);
  const swapped = await run("/bin/sh", [VERIFY_BINDS, ...verifyBindsArgs(stat, [{ ...app, ident: w.ident }]), ...echo]);
  assert.equal(swapped.exitCode, 125);
  assert.doesNotMatch(swapped.stdout, /ran/);
  assert.throws(() => verifyBindsArgs("stat", [app]), /absolute/);
});

test("loadConfig: a config.json parsed against the server's schema, or an error naming the file", () => {
  const schema = z.strictObject({ limit: z.int().positive(), name: z.string() });
  const file = join(home, "config.json");
  writeFileSync(file, JSON.stringify({ limit: 5, name: "x" }));
  assert.deepEqual(loadConfig(schema, file), { limit: 5, name: "x" });
  writeFileSync(file, JSON.stringify({ limit: -1, name: "x", extra: 1 }));
  assert.throws(() => loadConfig(schema, file), (e: Error) => e.message.includes(file) && /limit/.test(e.message) && /extra/.test(e.message));
  writeFileSync(file, "{not json");
  assert.throws(() => loadConfig(schema, file), (e: Error) => e.message.includes(file));
  assert.throws(() => loadConfig(schema, join(home, "none.json")), (e: Error) => e.message.includes("none.json"));
});
