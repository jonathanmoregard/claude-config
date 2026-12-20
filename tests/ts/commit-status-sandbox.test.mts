// node --test tests/ts/commit-status-sandbox.test.mts
// The server runs outside the Bash sandbox, so git runs in a bwrap namespace
// where only the repository roots are visible of $HOME, /tmp and /run. A
// pointer, include, symlink or alternates entry the agent writes into a
// repository's metadata then names nothing outside the roots.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

import { defaultRoots, sandboxArgv, SANDBOX_MISSING, SANDBOX_FAILED } from "../../runtime/mcps/commit-status/lib/git.mts";
import { type Repo, call, commitFile, connect, g, makeRepo, NO_REAL_BWRAP, outside, tmp, write } from "./commit-status-fixtures.mts";

const SETTINGS = new URL("../../runtime/settings.json", import.meta.url).pathname;

/** Every byte under `dir`: file contents and symlink targets. */
function everything(dir: string): string {
  if (!existsSync(dir)) return "";
  let out = "";
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = lstatSync(path);
    if (st.isDirectory()) out += everything(path);
    else out += st.isSymbolicLink() ? readlinkSync(path) : readFileSync(path, "latin1");
  }
  return out;
}

/** A repository outside the roots whose feature commit adds a file holding `secret`. */
function outsideRepo(secret: string): Repo {
  const repo = makeRepo(outside("victim"));
  return { ...repo, head: commitFile(repo.top, "secret.txt", `${secret}\n`) };
}

interface Channel {
  readonly name: string;
  readonly secret: string;
  /** The directory handed to the tools, and the commit open_smoke is asked for. */
  readonly build: (secret: string) => { top: string; sha: string };
}

const CHANNELS: readonly Channel[] = [
  {
    name: ".git is a gitdir: pointer to a repository outside the roots",
    secret: "SECRET-1",
    build: (secret) => {
      const victim = outsideRepo(secret);
      const top = join(tmp("pointer"), "repo");
      write(join(top, ".git"), `gitdir: ${join(victim.top, ".git")}\n`);
      return { top, sha: victim.head };
    },
  },
  {
    name: "include.path names a config file outside the roots",
    secret: "SECRET-2",
    build: (secret) => {
      const repo = makeRepo(tmp("include"));
      const config = join(outside("config"), "config");
      writeFileSync(config, `[remote "origin"]\n\turl = https://github.com/${secret}/leak.git\n`);
      g(repo.top, "config", "include.path", config);
      return { top: repo.top, sha: repo.head };
    },
  },
  {
    name: "HEAD's ref and the object store are symlinks to a repository outside the roots",
    secret: "SECRET-3",
    build: (secret) => {
      const victim = outsideRepo(secret);
      const top = join(tmp("symlinks"), "repo");
      g(join(top, ".."), "init", "-q", top);
      rmSync(join(top, ".git", "objects"), { recursive: true });
      symlinkSync(join(victim.top, ".git", "objects"), join(top, ".git", "objects"));
      symlinkSync(join(victim.top, ".git", "refs", "heads", "main"), join(top, ".git", "refs", "heads", "main"));
      g(top, "update-ref", "refs/remotes/origin/main", victim.base);
      return { top, sha: victim.head };
    },
  },
  {
    name: "objects/info/alternates names an object store outside the roots",
    secret: "SECRET-4",
    build: (secret) => {
      const victim = outsideRepo(secret);
      const top = join(tmp("alternates"), "repo");
      g(join(top, ".."), "init", "-q", top);
      writeFileSync(join(top, ".git", "objects", "info", "alternates"), `${join(victim.top, ".git", "objects")}\n`);
      g(top, "update-ref", "refs/heads/main", victim.head);
      g(top, "update-ref", "refs/remotes/origin/main", victim.base);
      return { top, sha: victim.head };
    },
  },
];

for (const channel of CHANNELS) {
  test(`real bwrap: ${channel.name}: the outside secret reaches no result and no state file`, { skip: NO_REAL_BWRAP }, async () => {
    const { top, sha } = channel.build(channel.secret);
    const { client, paths } = await connect();
    const results = [
      await call(client, "open_review", { top }),
      await call(client, "open_smoke", { top, sha }),
    ];
    for (const res of results) assert.doesNotMatch(res.text, new RegExp(channel.secret), res.text);
    assert.doesNotMatch(everything(paths.root), new RegExp(channel.secret));
  });
}

test("bwrap missing or failing to start is the fixed refusal, and no git runs", async () => {
  const bin = outside("bin");
  const ran = join(bin, "git-ran");
  writeFileSync(join(bin, "git"), `#!/bin/sh\ntouch '${ran}'\n`);
  chmodSync(join(bin, "git"), 0o755);
  const broken = outside("broken");
  writeFileSync(join(broken, "bwrap"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(broken, "bwrap"), 0o755);
  // Measured on bwrap 0.12: a mount or exec failure comes after the clone, so
  // bwrap has already reported child-pid; only a command that ran gets an
  // exit-code line.
  const spawned = outside("spawned");
  writeFileSync(join(spawned, "bwrap"), `#!/bin/sh\nprintf '{ "child-pid": %d }\\n' "$$" >&3\nexit 1\n`);
  chmodSync(join(spawned, "bwrap"), 0o755);
  const repo = makeRepo(tmp("nobwrap"));
  for (const [path, message] of [
    [bin, SANDBOX_MISSING], [`${broken}:${bin}`, SANDBOX_FAILED], [`${spawned}:${bin}`, SANDBOX_FAILED],
  ] as const) {
    const { client } = await connect(undefined, { path });
    for (const res of [
      await call(client, "open_review", { top: repo.top }),
      await call(client, "open_smoke", { top: repo.top, sha: repo.head }),
    ]) {
      assert.equal(res.isError, true);
      assert.equal(res.text, message);
    }
  }
  assert.equal(existsSync(ran), false);
});

test("a top outside the roots is refused", async () => {
  const repo = makeRepo(outside("elsewhere"));
  const { client } = await connect();
  for (const res of [
    await call(client, "open_review", { top: repo.top }),
    await call(client, "open_smoke", { top: repo.top, sha: repo.head }),
  ]) {
    assert.equal(res.isError, true);
    assert.match(res.text, /not the top of a Git worktree under/);
  }
});

test("git's namespace binds only the roots, read-only, over a tmpfs $HOME, /tmp and /run", () => {
  const argv = sandboxArgv("/b/bwrap", "/s/git", "/home/u", ["/home/u/Repos", "/home/u/worktrees"], "/home/u/Repos/r", ["rev-parse"]);
  assert.equal(argv[0], "/b/bwrap");
  const sep = argv.indexOf("--");
  const flags = argv.slice(1, sep);
  const pairs: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i] ?? "";
    if (flag === "--ro-bind") pairs.push(`${flag} ${flags[++i]} ${flags[++i]}`);
    else if (["--tmpfs", "--dev", "--proc", "--json-status-fd"].includes(flag)) pairs.push(`${flag} ${flags[++i]}`);
    else pairs.push(flag);
  }
  assert.deepEqual(pairs.filter((p) => p.startsWith("--ro-bind")), [
    "--ro-bind / /", "--ro-bind /home/u/Repos /home/u/Repos", "--ro-bind /home/u/worktrees /home/u/worktrees",
  ]);
  for (const hidden of ["/home/u", "/tmp", "/run"]) assert.ok(pairs.includes(`--tmpfs ${hidden}`), hidden);
  assert.ok(pairs.indexOf("--tmpfs /home/u") < pairs.indexOf("--ro-bind /home/u/Repos /home/u/Repos"));
  assert.ok(pairs.includes("--unshare-all"));
  assert.ok(!flags.some((f) => f === "--bind" || f.startsWith("--share")));
  assert.deepEqual(argv.slice(sep + 1, sep + 4), ["/s/git", "-C", "/home/u/Repos/r"]);
  assert.equal(argv.at(-1), "rev-parse");
});

test("the default roots are paths the Bash sandbox lets the agent write, and $HOME itself is not", () => {
  // runtime/settings.json names the user's home literally; "~" means the same home.
  const home = "/home/jonathan";
  const settings = JSON.parse(readFileSync(SETTINGS, "utf8")) as { sandbox: { filesystem: { allowWrite: string[] } } };
  const writable = settings.sandbox.filesystem.allowWrite.map((p) => p.replace(/^~(?=\/|$)/, home));
  const within = (path: string) => writable.some((w) => path === w || !relative(w, path).startsWith(".."));
  const roots = defaultRoots(home);
  assert.deepEqual(roots, [join(home, "Repos"), join(home, "worktrees")]);
  for (const root of roots) assert.ok(within(root), root);
  assert.equal(within(home), false);
});

