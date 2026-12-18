// node --test tests/ts/jobs-broker.test.mts
//
// runtime/mcps/jobs-broker: what a caller may hand the broker, the srt policy
// and unit it builds from the session's settings, the wrapper the unit runs,
// and the unit lifecycle. Tests marked "real unit" start actual systemd user
// units under srt and skip where there is no user manager, srt or session
// settings (CI runners, sandboxed sessions).
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync, constants, existsSync, globSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { realpath } from "../../runtime/mcps/jobs-broker/broker-paths.mts";
import {
  createServer, DEFAULT_RUNTIME_SEC, type Deps, type Done, type Exec, expandHome, jobCaches, logPath, MAX_LOG_BYTES,
  MAX_LOG_LINES, MAX_RUNTIME_SEC, policyPath, PROFILES, properties, realExec, settled, type Source, SRT, type SrtPolicy, startArgv,
  SYSTEM_BIN, toolLog, toolStart, toolStatus, toolStop, unitName, validateStart, WRAPPER,
} from "../../runtime/mcps/jobs-broker/server.mts";

const SERVER = new URL("../../runtime/mcps/jobs-broker/server.mts", import.meta.url).pathname;

function onPath(name: string): string {
  const found = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
  assert.ok(found, `${name} is not on PATH`);
  return found;
}
const STAT = onPath("stat");
const FLOCK = onPath("flock");

const cleanups: (() => void)[] = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); });

function ident(path: string): string {
  const st = statSync(path, { bigint: true });
  return `${st.dev}:${st.ino}`;
}

function values(props: string[], key: string): string[] {
  return props.filter((p) => p.split("=", 1)[0] === key).map((p) => p.slice(key.length + 1));
}

const SANDBOX = {
  enabled: true, autoAllowBashIfSandboxed: true,
  network: { allowedDomains: ["github.com", "cache.nixos.org"], allowAllUnixSockets: true, tlsTerminate: {} },
  filesystem: {
    allowWrite: ["~/Repos", "~/worktrees", "~/.cache/nix", "/srv/other"],
    denyRead: ["/run/dbus", "/tmp/kitty.sock-*"],
    denyWrite: ["~/Repos/main/release.key"],
  },
};

// arftl-allow: permission-widened (deny rules only: what a job must not touch)
const denyRules = (deny: unknown): Record<string, unknown> => ({ permissions: { deny } });

type Args = Record<string, unknown>;

class Home {
  readonly home: string;
  readonly repo: string;
  readonly project: string;
  sources: Source[];

  constructor() {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "jobs-broker-")));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    this.home = join(tmp, "home");
    for (const d of ["Repos/main/.git", "worktrees/wt", ".ssh", ".config/git", ".cache/nix", ".claude"]) {
      mkdirSync(join(this.home, d), { recursive: true });
    }
    this.repo = join(this.home, "Repos", "main");
    this.project = join(this.home, "Repos", "session");
    mkdirSync(this.project);
    writeFileSync(join(this.repo, ".git", "config"), "");
    this.writeSettings({ sandbox: SANDBOX });
    this.sources = [[join(this.home, ".claude", "settings.json"), true]];
  }

  writeSettings(settings: unknown, path: string = join(this.home, ".claude", "settings.json")): void {
    writeFileSync(path, JSON.stringify(settings));
  }

  startArgs(over: Args = {}): Args {
    return { repo: this.repo, argv: ["make", "check"], slug: "check", ...over };
  }

  job(over: Args = {}): ReturnType<typeof validateStart> {
    return validateStart(this.startArgs(over), this.home, this.project, null, () => this.sources);
  }

  deps(over: Partial<Deps> = {}): Deps {
    return {
      home: () => this.home, project: () => this.project, configDir: () => null, sources: () => this.sources,
      exec: async () => { throw new Error("no exec in this test"); },
      srt: SRT, flock: FLOCK, startTimeoutSec: 120, pollMs: 10, ...over,
    };
  }
}

const ok = (stdout = ""): Done => ({ code: 0, stdout, stderr: "", timedOut: false });

/** A user manager that knows one unit, answering `show` with LOADED. */
function fakeManager(h: Home, loaded = "not-found"): { calls: string[][]; state: { loaded: string }; deps: Deps } {
  const calls: string[][] = [];
  const state = { loaded };
  const exec: Exec = async (argv) => {
    if (argv[0] !== "systemctl") return ok();
    const rest = argv.slice(2);
    calls.push(rest);
    if (rest[0] !== "show") return ok();
    return ok(`LoadState=${state.loaded}\nActiveState=active\nSubState=exited\nResult=success\nExecMainStatus=0\n`
      + "ExecMainStartTimestamp=x\nExecMainExitTimestamp=y\n");
  };
  return { calls, state, deps: h.deps({ exec }) };
}

// --- slug ---

test("bad slugs are refused", () => {
  for (const slug of ["", "../x", "a/b", "x y", "-x", "a.b", "x".repeat(49), "a\nb", 5, null]) {
    assert.throws(() => unitName(slug), /slug must be/, String(slug));
  }
});

test("the unit carries the broker prefix", () => {
  assert.equal(unitName("nix-build_1"), "claude-job-nix-build_1");
});

// --- start validation ---

test("unknown start fields are refused", () => {
  const h = new Home();
  for (const extra of [{ unit: "claude-pull" }, { env: { A: "1" } }, { properties: ["X=1"] }]) {
    assert.throws(() => h.job(extra), /unexpected/, JSON.stringify(extra));
  }
});

test("argv is bounded", () => {
  const h = new Home();
  for (const argv of [[], "make", [1], ["a\0b"], Array(65).fill("x"), ["x".repeat(4097)]]) {
    assert.throws(() => h.job({ argv }), /argv must be/, String(argv).slice(0, 40));
  }
  h.job({ argv: ["😀".repeat(4096)] });
});

test("the runtime has a floor and a ceiling", () => {
  const h = new Home();
  for (const bad of [0, 9, MAX_RUNTIME_SEC + 1, true, "600", 10.5]) {
    assert.throws(() => h.job({ max_runtime_sec: bad }), /max_runtime_sec must be an integer between 10 and 21600/, String(bad));
  }
  assert.equal(h.job().runtime, DEFAULT_RUNTIME_SEC);
  assert.equal(h.job({ max_runtime_sec: MAX_RUNTIME_SEC }).runtime, MAX_RUNTIME_SEC);
});

test("the profile must be known", () => {
  assert.throws(() => new Home().job({ profile: "host" }), /profile must be one of: repo, nix/);
});

// --- repo path ---

function refused(h: Home, raw: unknown): void {
  assert.throws(() => h.job({ repo: raw }), Error, String(raw));
}

test("refuses home, the roots themselves and anything outside them", () => {
  const h = new Home();
  for (const raw of [h.home, join(h.home, "Repos"), join(h.home, "worktrees"), join(h.home, ".ssh"), "/etc",
    "Repos/main", "", `${h.home}/Repos/main/../../.ssh`, join(h.home, "Repos", "absent")]) {
    refused(h, raw);
  }
});

test("refuses a file", () => {
  const h = new Home();
  writeFileSync(join(h.home, "Repos", "file"), "x");
  refused(h, join(h.home, "Repos", "file"));
});

test("refuses a symlinked last component, even into a root", () => {
  const h = new Home();
  symlinkSync(h.repo, join(h.home, "worktrees", "link"));
  assert.throws(() => h.job({ repo: join(h.home, "worktrees", "link") }), /a symlink is refused/);
});

test("refuses a symlinked parent escaping the roots", () => {
  const h = new Home();
  symlinkSync(h.home, join(h.home, "worktrees", "esc"));
  assert.throws(() => h.job({ repo: join(h.home, "worktrees", "esc", ".ssh") }), /not inside ~\/Repos or ~\/worktrees/);
});

test("a symlinked .git is refused", () => {
  const h = new Home();
  const wt = join(h.home, "worktrees", "wt");
  symlinkSync(join(h.repo, ".git"), join(wt, ".git"));
  assert.throws(() => h.job({ repo: wt }), /work tree/);
});

test("a worktree whose git dir is outside the roots is refused", () => {
  const h = new Home();
  const wt = join(h.home, "worktrees", "wt");
  writeFileSync(join(wt, ".git"), `gitdir: ${join(h.home, ".ssh")}\n`);
  assert.throws(() => h.job({ repo: wt }), /not inside/);
});

test("refuses characters systemd parses in a path list", () => {
  const h = new Home();
  for (const char of [" ", "\t", "\n", '"', "'", "\\", ":", "%", ";", "$"]) {
    const repo = join(h.home, "Repos", `a${char}b`);
    mkdirSync(repo);
    assert.throws(() => h.job({ repo }), /has characters other than/, JSON.stringify(char));
  }
});

test("refuses a clean argument whose real path is not", () => {
  const h = new Home();
  const spaced = join(h.home, "Repos", "sp ace");
  mkdirSync(join(spaced, "r"), { recursive: true });
  symlinkSync(spaced, join(h.home, "Repos", "clean"));
  assert.throws(() => h.job({ repo: join(h.home, "Repos", "clean", "r") }), /has characters other than/);
});

function makeGitDir(path: string): string {
  for (const d of ["objects", "refs", "hooks"]) mkdirSync(join(path, d), { recursive: true });
  writeFileSync(join(path, "HEAD"), "ref: refs/heads/main\n");
  return path;
}

test("refuses any path inside a git dir", () => {
  const h = new Home();
  const bare = makeGitDir(join(h.home, "Repos", "bare"));
  makeGitDir(join(h.repo, ".git"));
  symlinkSync(join(h.repo, ".git"), join(h.home, "Repos", "into-git"));
  for (const raw of [join(h.repo, ".git"), join(h.repo, ".git", "hooks"), bare, join(bare, "hooks"),
    join(h.home, "Repos", "into-git", "hooks")]) {
    assert.throws(() => h.job({ repo: raw }), /inside a git directory/, raw);
  }
});

test("the repo must be the top level of a work tree", () => {
  const h = new Home();
  mkdirSync(join(h.repo, "src"));
  mkdirSync(join(h.home, "Repos", "plain"));
  for (const raw of [join(h.repo, "src"), join(h.home, "Repos", "plain")]) {
    assert.throws(() => h.job({ repo: raw }), /is not the top level of a git work tree/, raw);
  }
});

test("realpath resolves '..' after the symlink before it, as the kernel does", () => {
  const h = new Home();
  mkdirSync(join(h.home, "Repos", "deep", "inner"), { recursive: true });
  symlinkSync(join(h.home, "Repos", "deep", "inner"), join(h.home, "worktrees", "hop"));
  assert.equal(realpath(`${h.home}/worktrees/hop/../x`), join(h.home, "Repos", "deep", "x"));
  assert.equal(realpath(`${h.home}/absent/../Repos`), join(h.home, "Repos"));
});

// --- srt policy ---

test("the network is the session's", () => {
  assert.deepEqual(new Home().job().policy["network"], { deniedDomains: [], ...SANDBOX.network });
});

test("reads are denied as in the session", () => {
  assert.deepEqual(new Home().job().policy["filesystem"]["denyRead"], SANDBOX.filesystem.denyRead);
});

test("writes reach only the repo and the job caches, in every profile", () => {
  const h = new Home();
  const caches = Object.values(jobCaches(h.home));
  for (const profile of PROFILES) {
    assert.deepEqual(h.job({ profile }).policy["filesystem"]["allowWrite"], [h.repo, ...caches], profile);
  }
});

test("the job caches include an XDG_CACHE_HOME of their own", () => {
  const h = new Home();
  assert.equal(dirname(jobCaches(h.home)["XDG_CACHE_HOME"] ?? ""), join(h.home, ".cache/claude-jobs"));
});

test("the job caches are never the host's or the session's", () => {
  const h = new Home();
  const allowWrite = [...SANDBOX.filesystem.allowWrite, "~/.cargo", "~/.cache/uv"];
  h.writeSettings({ sandbox: { ...SANDBOX, filesystem: { ...SANDBOX.filesystem, allowWrite } } });
  const session = allowWrite.map((p) => expandHome(p, h.home));
  const under = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`);
  for (const cache of Object.values(jobCaches(h.home))) {
    assert.deepEqual(session.filter((s) => under(cache, s) || under(s, cache)), [], cache);
  }
});

test("Claude Code's own project config denies hold in the repo", () => {
  const h = new Home();
  const deny = h.job().policy["filesystem"]["denyWrite"] as string[];
  for (const rel of [".claude/settings.json", ".claude/settings.local.json", ".claude/skills", ".claude/hooks",
    ".claude/output-styles", ".claude/workflows"]) {
    assert.ok(deny.includes(join(h.repo, rel)), rel);
  }
  assert.ok(deny.includes("~/Repos/main/release.key"));
});

function withDeny(h: Home, rules: unknown[], extra: Args = {}): SrtPolicy {
  h.writeSettings({ sandbox: SANDBOX, ...denyRules(rules), ...extra });
  return h.job().policy;
}

const list = (v: unknown): string[] => v as string[];

test("Read deny rules are denied reads, as Claude Code resolves them", () => {
  const h = new Home();
  const fs = withDeny(h, ["Read(//srv/secret)", "Read(~/.aws/**)", "Read(.env)", "Read(/private/x)", "Read(**/*.pem)",
    "Read(./a//b/./c/)"])["filesystem"]!;
  for (const path of ["/srv/secret", `${h.home}/.aws/**`, `${h.repo}/.env`, `${h.home}/.claude/private/x`,
    `${h.repo}/private/x`, `${h.repo}/**/*.pem`, `${h.repo}/a/b/c`]) {
    assert.ok(list(fs["denyRead"]).includes(path), path);
  }
  assert.ok(!list(fs["denyWrite"]).includes("/srv/secret"));
});

test("Edit and Write deny rules are denied writes", () => {
  const h = new Home();
  const fs = withDeny(h, ["Edit(//srv/locked)", "Write(~/.zshrc)", "Edit(build/out.txt)"])["filesystem"]!;
  for (const path of ["/srv/locked", `${h.home}/.zshrc`, `${h.repo}/build/out.txt`]) {
    assert.ok(list(fs["denyWrite"]).includes(path), path);
  }
  assert.ok(!list(fs["denyRead"]).includes("/srv/locked"));
});

test("deny rules are read after Python's strip, padding included", () => {
  const h = new Home();
  const fs = withDeny(h, ["\x1c Read(//srv/padded)\x85 "])["filesystem"]!;
  assert.ok(list(fs["denyRead"]).includes("/srv/padded"));
});

test("other tools' rules do not reach the filesystem policy", () => {
  const h = new Home();
  const fs = withDeny(h, ["Bash(rm *)", "Grep(//srv/g)", "mcp__x__y", "WebSearch"])["filesystem"]!;
  assert.deepEqual(fs["denyRead"], SANDBOX.filesystem.denyRead);
  assert.ok(!list(fs["denyWrite"]).includes("/srv/g"));
});

test("WebFetch domain deny rules are denied domains", () => {
  const h = new Home();
  const net = withDeny(h, ["WebFetch(domain:evil.example)", "WebFetch"])["network"]!;
  assert.ok(list(net["deniedDomains"]).includes("evil.example"));
});

test("managed settings denies are merged", () => {
  const h = new Home();
  const managed = join(h.home, "managed-settings.json");
  h.writeSettings({ ...denyRules(["Read(//srv/managed)"]), sandbox: { filesystem: { denyWrite: ["/srv/mw"] } } }, managed);
  h.sources = [...h.sources, [managed, false], [join(h.home, "absent.json"), false]];
  const fs = h.job().policy["filesystem"]!;
  assert.ok(list(fs["denyRead"]).includes("/srv/managed"));
  assert.ok(list(fs["denyWrite"]).includes("/srv/mw"));
});

test("managed settings may hold nothing but deny entries", () => {
  const h = new Home();
  const managed = join(h.home, "managed-settings.json");
  h.sources = [...h.sources, [managed, false]];
  for (const sandbox of [{ filesystem: { allowWrite: ["/"] } }, { network: { allowedDomains: ["x"] } }, { enabled: false }]) {
    h.writeSettings({ sandbox }, managed);
    assert.throws(() => h.job(), /only deny entries of a sandbox block are understood here/, JSON.stringify(sandbox));
  }
});

test("project deny rules are merged and project allows never widen", () => {
  const h = new Home();
  mkdirSync(join(h.repo, ".claude"));
  // arftl-allow: permission-widened (a project allow the broker must ignore)
  h.writeSettings({
    permissions: { deny: ["Read(./reports/held/**)", "Edit(build/locked)", "Read(/abs-looking)"], allow: ["Edit(//srv/widened/**)"] },
    sandbox: { filesystem: { allowWrite: ["/srv/widened"], denyRead: ["/srv/pd"] }, network: { allowedDomains: ["evil.example"] } },
  }, join(h.repo, ".claude/settings.local.json"));
  h.writeSettings(denyRules(["Read(//srv/shared)"]), join(h.repo, ".claude/settings.json"));
  const policy = h.job().policy;
  const fs = policy["filesystem"]!;
  const reads = list(fs["denyRead"]).map((p) => p.replace(/\/\*\*$/, ""));
  for (const path of [`${h.repo}/reports/held`, "/srv/shared", "/srv/pd", `${h.repo}/abs-looking`, `${h.repo}/.claude/abs-looking`]) {
    assert.ok(reads.includes(path), path);
  }
  assert.ok(list(fs["denyWrite"]).includes(`${h.repo}/build/locked`));
  assert.ok(!list(fs["allowWrite"]).includes("/srv/widened"));
  assert.ok(!list(policy["network"]!["allowedDomains"]).includes("evil.example"));
});

test("the session's own project denies reach a job in another repo", () => {
  const h = new Home();
  mkdirSync(join(h.project, ".claude"));
  h.writeSettings(denyRules([`Read(/${h.repo}/s.txt)`, "Edit(build/out)"]), join(h.project, ".claude/settings.json"));
  const fs = h.job().policy["filesystem"]!;
  assert.ok(list(fs["denyRead"]).includes(`${h.repo}/s.txt`));
  assert.ok(list(fs["denyWrite"]).includes(`${h.project}/build/out`));
});

test("unreadable session project settings refuse to start", () => {
  const h = new Home();
  mkdirSync(join(h.project, ".claude"));
  writeFileSync(join(h.project, ".claude/settings.local.json"), "{not json");
  assert.throws(() => h.job(), (e: Error) => e.message.includes(`cannot read ${h.project}/.claude/settings.local.json`));
});

test("unreadable project settings refuse to start", () => {
  const h = new Home();
  mkdirSync(join(h.repo, ".claude"));
  for (const bad of ["{not json", "\ufeff{}", Buffer.concat([Buffer.from("{\"a\": \""), Buffer.from([0xff]), Buffer.from("\"}")])]) {
    writeFileSync(join(h.repo, ".claude/settings.local.json"), bad);
    assert.throws(() => h.job(), /cannot read .*settings\.local\.json/, String(bad));
  }
});

test("untranslatable settings refuse to start", () => {
  const h = new Home();
  const cases: [string, unknown, RegExp][] = [
    ["bare Read", ["Read"], /names no path/], ["empty Edit", ["Edit()"], /names no path/],
    ["escape", ["Read(a\\*b)"], /rule path 'a\\\\\*b' has an escape/], ["not a string", [{ Read: "x" }], /deny rule \{'Read': 'x'\} is not a string/],
    ["bare Edit", ["Edit"], /names no path/], ["not a list", "Read(x)", /not a list/],
  ];
  for (const [name, deny, message] of cases) {
    h.writeSettings({ sandbox: SANDBOX, ...denyRules(deny) });
    assert.throws(() => h.job(), message, name);
  }
});

test("deny lists that are not lists of strings refuse to start", () => {
  const h = new Home();
  for (const [key, value] of [["denyRead", "/etc"], ["denyWrite", [1]]] as const) {
    h.writeSettings({ sandbox: { ...SANDBOX, filesystem: { ...SANDBOX.filesystem, [key]: value } } });
    assert.throws(() => h.job(), new RegExp(key), key);
  }
  h.writeSettings({ sandbox: { ...SANDBOX, network: { ...SANDBOX.network, deniedDomains: "evil.test" } } });
  assert.throws(() => h.job(), /deniedDomains/);
});

test("a settings block of the wrong shape refuses to start", () => {
  const h = new Home();
  for (const settings of [{ sandbox: { ...SANDBOX, filesystem: ["denyRead"] } }, { sandbox: { ...SANDBOX, network: "x" } },
    { sandbox: SANDBOX, permissions: ["deny"] }]) {
    h.writeSettings(settings);
    assert.throws(() => h.job(), Error, JSON.stringify(settings));
  }
  mkdirSync(join(h.repo, ".claude"));
  h.writeSettings({ sandbox: SANDBOX });
  for (const project of [{ sandbox: "on" }, { sandbox: { filesystem: "x" } }, { permissions: ["deny"] }]) {
    h.writeSettings(project, join(h.repo, ".claude/settings.json"));
    assert.throws(() => h.job(), /sandbox or permissions is not an object/, JSON.stringify(project));
  }
});

test("unreadable managed settings refuse to start", () => {
  const h = new Home();
  const managed = join(h.home, "managed-settings.json");
  writeFileSync(managed, "{not json");
  h.sources = [...h.sources, [managed, false]];
  assert.throws(() => h.job(), /managed-settings/);
});

test("nothing starts without the session's sandbox policy", () => {
  const h = new Home();
  const settings = join(h.home, ".claude", "settings.json");
  for (const content of [{ model: "haiku" }, { sandbox: "on" }, null]) {
    if (content === null) unlinkSync(settings);
    else h.writeSettings(content);
    assert.throws(() => h.job(), /sandbox/, JSON.stringify(content));
  }
});

// --- unit properties ---

const HARDENING = [
  "ProtectSystem=strict", "ProtectHome=tmpfs", "PrivateTmp=yes", "PrivateUsers=self",
  "NoNewPrivileges=yes", "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK",
  "SystemCallFilter=@system-service @mount", "SystemCallErrorNumber=EPERM", "PrivatePIDs=yes",
  "RestrictNamespaces=user mnt pid net", "PrivateIPC=yes", "PrivateDevices=yes",
  "ProtectKernelModules=yes", "ProtectControlGroups=yes", "ProtectClock=yes",
  "LockPersonality=yes", "RestrictRealtime=yes", "RestrictSUIDSGID=yes",
  "CapabilityBoundingSet=", "RemainAfterExit=yes", "Type=oneshot",
];

test("hardening is present in every profile", () => {
  const h = new Home();
  for (const profile of ["repo", "nix"]) {
    const props = properties(h.job({ profile }), h.home);
    for (const p of HARDENING) assert.ok(props.includes(p), `${profile}: ${p}`);
    for (const hidden of ["/run/github-app", "/run/dbus", "/run/nscd", "/run/agenix", "/run/agenix.d", "/run/secrets"]) {
      assert.ok(props.includes(`InaccessiblePaths=-${hidden}`), `${profile}: ${hidden}`);
    }
  }
});

test("the repo profile writes only the repo and the job caches", () => {
  const h = new Home();
  const props = properties(h.job({ profile: "repo" }), h.home);
  const caches = new Set(Object.values(jobCaches(h.home)));
  assert.deepEqual(values(props, "BindPaths").filter((p) => !caches.has(p) && p !== h.repo && !p.startsWith(`${h.repo}/`)), []);
  assert.ok(values(props, "BindReadOnlyPaths").includes(`-${h.home}/.config/git`));
  assert.deepEqual(values(props, "WorkingDirectory"), [h.repo]);
  assert.ok(!props.includes("Slice=ram-heavy.slice"));
});

test("the nix profile adds the heavy slice and no host cache", () => {
  const h = new Home();
  const props = properties(h.job({ profile: "nix" }), h.home);
  assert.deepEqual(values(props, "BindPaths"), values(properties(h.job({ profile: "repo" }), h.home), "BindPaths"));
  assert.ok(values(props, "BindReadOnlyPaths").includes(`-${h.home}/.nix-memory-pressure`));
  assert.ok(props.includes("Slice=ram-heavy.slice"));
  assert.ok(props.includes("OOMPolicy=kill"));
});

test("the runtime bound and the failure recorder", () => {
  const h = new Home();
  const props = properties(h.job({ max_runtime_sec: 600 }), h.home);
  assert.deepEqual(values(props, "TimeoutStartSec"), ["600"]);
  const log = join(h.home, ".local/state/claude-jobs/claude-job-check.log");
  assert.deepEqual(values(props, "StandardOutput"), [`append:${log}`]);
  const [record, ...more] = values(props, "ExecStopPost");
  assert.deepEqual(more, []);
  assert.ok(record?.startsWith("+"), record);
  assert.ok(record?.endsWith(`record-user-unit-failure claude-job-check ${log}`), record);
  const recorder = record?.split(" ")[1] ?? "";
  assert.ok(existsSync(recorder), `the recorder the unit runs exists: ${recorder}`);
});

test("every bound repo path is identity-checked", () => {
  const h = new Home();
  const wt = join(h.home, "worktrees", "wt");
  const admin = join(h.repo, ".git", "worktrees", "wt");
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(admin, "commondir"), "../..\n");
  writeFileSync(join(wt, ".git"), `gitdir: ${admin}\n`);
  const job = h.job({ repo: wt });
  const props = properties(job, h.home);
  const bound = new Set(["BindPaths", "BindReadOnlyPaths"].flatMap((k) => values(props, k)).map((v) => v.replace(/^-/, "")));
  const cmd = startArgv(job, h.home);
  const statAt = cmd.indexOf("jobs-broker") + 2;
  assert.equal(cmd[statAt], `${SYSTEM_BIN}/stat`);
  const end = cmd.indexOf("--", statAt);
  const checked = new Set(cmd.slice(statAt + 1, end).filter((_, i) => i % 2 === 0));
  const underRoots = new Set([...bound].filter((p) => p.startsWith(join(h.home, "Repos")) || p.startsWith(join(h.home, "worktrees"))));
  assert.ok(underRoots.size > 0);
  assert.deepEqual(underRoots, checked);
  assert.ok(underRoots.has(join(h.repo, ".git")), "the common dir is bound, not the admin dir under it");
  assert.ok(!underRoots.has(admin));
});

test("a CRLF gitdir pointer is read as Python's universal newlines read it", () => {
  const h = new Home();
  const wt = join(h.home, "worktrees", "wt");
  const admin = join(h.home, "Repos", "admin");
  makeGitDir(admin);
  writeFileSync(join(wt, ".git"), `gitdir: ${admin}\r\n`);
  assert.deepEqual(h.job({ repo: wt }).readonly.map(([p]) => p), [admin]);
});

test("argv runs under srt with the policy bound read-only", () => {
  const h = new Home();
  const job = h.job();
  const cmd = startArgv(job, h.home);
  const policy = policyPath(h.home, job.unit);
  assert.deepEqual(cmd.slice(-4), [policy, "--", "make", "check"]);
  assert.deepEqual(cmd.slice(-7, -4), ["--", SRT, "-s"]);
  const props = properties(job, h.home);
  assert.ok(values(props, "BindReadOnlyPaths").includes(policy));
  assert.ok(!values(props, "BindPaths").includes(policy));
});

test("the unit's environment is fixed, the job caches included", () => {
  const h = new Home();
  const cmd = startArgv(h.job(), h.home);
  const user = userInfo().username;
  const env = cmd.slice(cmd.indexOf(`${SYSTEM_BIN}/env`) + 2, cmd.indexOf(`${SYSTEM_BIN}/bash`));
  assert.deepEqual(env, [`HOME=${h.home}`, `USER=${user}`, `LOGNAME=${user}`, "LANG=C.UTF-8",
    `PATH=/etc/profiles/per-user/${user}/bin:${SYSTEM_BIN}`,
    ...Object.entries(jobCaches(h.home)).map(([k, v]) => `${k}=${v}`)]);
  assert.equal(cmd[cmd.indexOf(`${SYSTEM_BIN}/env`) + 1], "-i");
});

test("start writes the policy the job runs under", async () => {
  const h = new Home();
  const started: string[][] = [];
  const exec: Exec = async (argv) => {
    if (argv[0] === "systemd-run") { started.push([...argv]); return ok(); }
    return ok("LoadState=not-found\n");
  };
  const reply = await toolStart(h.startArgs(), h.deps({ exec }));
  const job = h.job();
  const written = policyPath(h.home, job.unit);
  assert.deepEqual(JSON.parse(readFileSync(written, "utf8")), job.policy);
  assert.equal(statSync(written).mode & 0o777, 0o600);
  assert.equal(statSync(logPath(h.home, job.unit)).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(written)).mode & 0o777, 0o700);
  for (const cache of Object.values(jobCaches(h.home))) assert.equal(statSync(cache).mode & 0o777, 0o700, cache);
  assert.equal(started.length, 1);
  assert.deepEqual(started[0], startArgv(job, h.home));
  assert.equal(reply, `started claude-job-check.service in ${h.repo} (profile repo, stopped after 14400s)\n`
    + `log: ${logPath(h.home, job.unit)}\noutcome: status slug=check wait_sec<=540; host side: wait-for unit claude-job-check --user`);
});

test("the caller's argv never reaches the unit's properties", () => {
  const h = new Home();
  const argv = ["sh", "-c", "PrivateNetwork=no", "BindPaths=/"];
  const job = h.job({ argv });
  const props = properties(job, h.home);
  assert.deepEqual(props.filter((p) => p.includes("PrivateNetwork=no") || p === "BindPaths=/"), []);
  const cmd = startArgv(job, h.home);
  assert.deepEqual(cmd.slice(-argv.length), argv);
  assert.equal(cmd[cmd.length - argv.length - 1], "--");
  assert.ok(cmd.includes("--expand-environment=no"));
  assert.ok(cmd.includes("--unit=claude-job-check"));
});

// --- the wrapper the unit runs ---

function wrapperDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "jobs-broker-wrapper-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runWrapper(dir: string, want: string, ...argv: string[]): { status: number | null; stdout: string } {
  const done = spawnSync("bash", ["-c", WRAPPER, "jobs-broker", join(dir, "tmp"), STAT, dir, want, "--", ...argv],
    { encoding: "utf8", timeout: 30_000 });
  return { status: done.status, stdout: done.stdout };
}

test("the wrapper runs argv and appends the markers", () => {
  const dir = wrapperDir();
  assert.deepEqual(runWrapper(dir, ident(dir), "echo", "hi"), { status: 0, stdout: "hi\nMARKER_OK\n" });
  assert.ok(statSync(join(dir, "tmp")).isDirectory());
  assert.equal(statSync(join(dir, "tmp")).mode & 0o777, 0o700);
  assert.deepEqual(runWrapper(dir, ident(dir), "sh", "-c", "exit 3"), { status: 3, stdout: "MARKER_FAILED rc=3\n" });
});

test("the job's own exit 143 is not a stop", () => {
  const dir = wrapperDir();
  assert.deepEqual(runWrapper(dir, ident(dir), "sh", "-c", "exit 143"), { status: 1, stdout: "MARKER_FAILED rc=143\n" });
});

test("TERM reports a stop", async () => {
  const dir = wrapperDir();
  const child = spawn("bash", ["-c", WRAPPER, "jobs-broker", join(dir, "tmp"), STAT, dir, ident(dir), "--", "sleep", "30"],
    { stdio: ["ignore", "pipe", "inherit"], detached: true });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (c: string) => { out += c; });
  const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  await sleep(500);
  process.kill(-(child.pid ?? 0), "SIGTERM");
  assert.equal(await exited, 143);
  assert.match(out, /MARKER_FAILED stopped/);
});

test("a swapped directory is refused before argv runs", () => {
  const dir = wrapperDir();
  const done = runWrapper(dir, "1:1", "touch", join(dir, "ran"));
  assert.equal(done.status, 125);
  assert.ok(!existsSync(join(dir, "ran")));
  assert.match(done.stdout, /MARKER_FAILED rc=125/);
});

// --- the broker's own units ---

test("status, log and stop touch only the prefixed unit", async () => {
  const h = new Home();
  const m = fakeManager(h, "loaded");
  await toolStatus({ slug: "pull" }, m.deps);
  await toolLog({ slug: "pull" }, m.deps);
  await toolStop({ slug: "pull" }, m.deps);
  assert.deepEqual(new Set(m.calls.flat().filter((a) => a.endsWith(".service"))), new Set(["claude-job-pull.service"]));
  assert.deepEqual(m.calls.map((a) => a[0]).filter((a) => a !== "show"), ["stop", "reset-failed"]);
});

test("a queued unit is not settled before its command ran", () => {
  // systemd-run --no-block: the unit exists, inactive/dead, Result=success, before ExecStart has run.
  const queued = { LoadState: "loaded", ActiveState: "inactive", SubState: "dead", Result: "success", ExecMainStatus: "0",
    ExecMainStartTimestamp: "", ExecMainExitTimestamp: "" };
  assert.equal(settled(queued), false);
  assert.equal(settled({ ...queued, ExecMainStartTimestamp: "x", ExecMainExitTimestamp: "y" }), true);
  assert.equal(settled({ ...queued, ActiveState: "failed" }), true);
  assert.equal(settled({ ...queued, ActiveState: "active", SubState: "exited" }), true);
  assert.equal(settled({ ...queued, ActiveState: "activating", SubState: "start" }), false);
});

test("status waits for the unit to settle, and no longer than wait_sec", async () => {
  const h = new Home();
  let shows = 0;
  const exec: Exec = async () => {
    shows += 1;
    const state = shows < 3 ? "ActiveState=activating\nSubState=start\n" : "ActiveState=failed\nSubState=failed\n";
    return ok(`LoadState=loaded\n${state}Result=exit-code\nExecMainStatus=3\nExecMainStartTimestamp=a\nExecMainExitTimestamp=\n`);
  };
  const done = await toolStatus({ slug: "x", wait_sec: 5 }, h.deps({ exec }));
  assert.equal(shows, 3);
  assert.equal(done, "unit claude-job-x.service failed/failed result=exit-code status=3 started=a exited=\n"
    + `settled; log: ${logPath(h.home, "claude-job-x")}`);
  shows = 0;
  const now = await toolStatus({ slug: "x" }, h.deps({ exec }));
  assert.equal(shows, 1);
  assert.match(now, /activating\/start .*\nrunning; log: /);
});

test("status of a unit that is not loaded says so", async () => {
  const h = new Home();
  const done = await toolStatus({ slug: "gone" }, fakeManager(h).deps);
  assert.equal(done, "no job claude-job-gone.service is loaded (never started, or stopped)");
});

test("a systemctl that does not answer is an error, never an empty state", async () => {
  const h = new Home();
  const exec: Exec = async () => ({ code: null, stdout: "", stderr: "", timedOut: true });
  for (const call of [() => toolStatus({ slug: "x" }, h.deps({ exec })), () => toolStop({ slug: "x" }, h.deps({ exec })),
    () => toolStart(h.startArgs(), h.deps({ exec }))]) {
    await assert.rejects(call, /^Error: Command '\['systemctl', '--user', 'show', .*'claude-job-.*\.service'\]' timed out after 60 seconds$/);
  }
  const failing: Exec = async () => ({ code: 1, stdout: "", stderr: "  Failed to connect to bus  ", timedOut: false });
  await assert.rejects(toolStatus({ slug: "x" }, h.deps({ exec: failing })),
    /^Error: systemctl could not answer about claude-job-x\.service: Failed to connect to bus$/);
});

test("raw unit names are refused", async () => {
  const h = new Home();
  const m = fakeManager(h, "loaded");
  for (const args of [{ slug: "pull", unit: "claude-pull" }, { unit: "claude-pull" }, { slug: "claude-pull.service" }]) {
    for (const tool of [toolStatus, toolLog, toolStop]) {
      await assert.rejects(tool(args, m.deps), Error, `${tool.name} ${JSON.stringify(args)}`);
    }
  }
  assert.deepEqual(m.calls, []);
});

test("stop refuses a unit that is not loaded", async () => {
  const h = new Home();
  const m = fakeManager(h);
  await assert.rejects(toolStop({ slug: "pull" }, m.deps), /no job claude-job-pull\.service is loaded/);
  assert.ok(!m.calls.some((a) => a[0] === "stop"));
});

test("stop reports what it stopped and keeps the log", async () => {
  const h = new Home();
  const m = fakeManager(h, "loaded");
  assert.equal(await toolStop({ slug: "pull" }, m.deps), "stopped and unloaded claude-job-pull.service (was active/exited "
    + `result=success); log kept at ${logPath(h.home, "claude-job-pull")}`);
  const failing: Exec = async (argv) => argv[2] === "stop"
    ? { code: 1, stdout: "", stderr: "Job failed\n", timedOut: false } : ok("LoadState=loaded\n");
  await assert.rejects(toolStop({ slug: "pull" }, h.deps({ exec: failing })), /^Error: could not stop claude-job-pull\.service: Job failed$/);
});

test("start refuses a loaded unit and keeps its log", async () => {
  const h = new Home();
  const m = fakeManager(h, "loaded");
  const log = join(h.home, ".local/state/claude-jobs/claude-job-check.log");
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, "previous run\n");
  await assert.rejects(toolStart(h.startArgs(), m.deps),
    /claude-job-check\.service already exists; stop it first or pick a new slug/);
  assert.equal(readFileSync(log, "utf8"), "previous run\n");
});

test("a failed or slow systemd-run is reported as the unit it left", async () => {
  const h = new Home();
  let loaded = "not-found";
  const exec = (run: Done): Exec => async (argv) => argv[0] === "systemd-run" ? run : ok(`LoadState=${loaded}\nActiveState=activating\nSubState=start\n`);
  await assert.rejects(toolStart(h.startArgs(), h.deps({ exec: exec({ code: 1, stdout: "", stderr: " Unit exists \n", timedOut: false }) })),
    /^Error: systemd-run could not start claude-job-check\.service: Unit exists$/);
  const slow: Done = { code: null, stdout: "", stderr: "", timedOut: true };
  await assert.rejects(toolStart(h.startArgs(), h.deps({ exec: exec(slow) })),
    /^Error: systemd-run did not answer within 120s and claude-job-check\.service was not loaded when checked: job not started \(check status before reusing the slug\)$/);
  const runs = exec(slow);
  const late: Exec = async (argv) => { const r = await runs(argv, 0, {}); if (argv[0] === "systemd-run") loaded = "loaded"; return r; };
  assert.match(await toolStart(h.startArgs(), h.deps({ exec: late })),
    /^started claude-job-check\.service .*\)\nsystemd-run timed out after 120s, but the unit is activating\/start\nlog: /);
});

test("the log tail is bounded in lines", async () => {
  const h = new Home();
  const log = join(h.home, ".local/state/claude-jobs/claude-job-check.log");
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, Array.from({ length: 1000 }, (_, i) => `line ${i}\n`).join(""));
  const text = await toolLog({ slug: "check", lines: 3 }, h.deps());
  assert.equal(text, `${log}, last 3 lines:\nline 997\nline 998\nline 999`);
  await assert.rejects(toolLog({ slug: "check", lines: MAX_LOG_LINES + 1 }, h.deps()), /lines must be an integer between 1 and 500/);
});

test("the log tail is bounded in bytes and never follows a symlink", async () => {
  const h = new Home();
  const log = join(h.home, ".local/state/claude-jobs/claude-job-check.log");
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, `FIRST\n${"x".repeat(MAX_LOG_BYTES)}\nlast\r\nend`);
  const text = await toolLog({ slug: "check", lines: 500 }, h.deps());
  assert.ok(!text.includes("FIRST"));
  assert.ok(text.endsWith("\nlast\nend"), text.slice(-20));
  assert.equal(await toolLog({ slug: "absent" }, h.deps()), `no log at ${join(h.home, ".local/state/claude-jobs/claude-job-absent.log")}`);
  writeFileSync(join(h.home, "secret"), "SECRET\n");
  symlinkSync(join(h.home, "secret"), join(h.home, ".local/state/claude-jobs/claude-job-link.log"));
  await assert.rejects(toolLog({ slug: "link" }, h.deps()), /ELOOP/);
});

test("concurrent starts of one slug start one job and keep its log", async () => {
  const h = new Home();
  let loaded = "not-found";
  let shows = 0;
  let releaseFirst!: () => void;
  const firstHeld = new Promise<void>((r) => { releaseFirst = r; });
  const exec: Exec = async (argv) => {
    if (argv[0] === "systemd-run") {
      loaded = "loaded";
      writeFileSync(logPath(h.home, "claude-job-check"), "FIRST-JOB-OUTPUT\n", { flag: "a" });
      return ok();
    }
    const snap = ok(`LoadState=${loaded}\n`);
    shows += 1;
    if (shows === 1) await Promise.race([firstHeld, sleep(1500)]);
    else releaseFirst();
    return snap;
  };
  const outcomes = await Promise.allSettled([toolStart(h.startArgs(), h.deps({ exec })), toolStart(h.startArgs(), h.deps({ exec }))]);
  const started = outcomes.filter((o) => o.status === "fulfilled");
  const refused = outcomes.flatMap((o) => o.status === "rejected" ? [String(o.reason)] : []);
  assert.equal(started.length, 1, JSON.stringify(outcomes));
  assert.equal(refused.length, 1);
  assert.match(refused[0] ?? "", /already exists/);
  assert.equal(readFileSync(logPath(h.home, "claude-job-check"), "utf8"), "FIRST-JOB-OUTPUT\n");
});

test("start waits for the start lock another broker process holds", async () => {
  const h = new Home();
  const state = join(h.home, ".local/state/claude-jobs");
  mkdirSync(state, { recursive: true });
  const holder = spawn(FLOCK, ["-x", join(state, ".start.lock"), "-c", "echo held; exec sleep 30"], { stdio: ["ignore", "pipe", "inherit"] });
  cleanups.push(() => holder.kill("SIGKILL"));
  await new Promise<void>((r) => holder.stdout.once("data", () => r()));
  let shown = false;
  const exec: Exec = async (argv) => { if (argv[0] !== "systemd-run") shown = true; return ok("LoadState=not-found\n"); };
  const start = toolStart(h.startArgs(), h.deps({ exec }));
  await sleep(500);
  assert.equal(shown, false, "the unit was checked while another process held the lock");
  holder.kill("SIGKILL");
  await start;
  assert.equal(shown, true);
});

test("start never follows a symlinked lock file", async () => {
  const h = new Home();
  const state = join(h.home, ".local/state/claude-jobs");
  mkdirSync(state, { recursive: true });
  symlinkSync(join(h.home, "elsewhere"), join(state, ".start.lock"));
  await assert.rejects(toolStart(h.startArgs(), fakeManager(h).deps), /ELOOP/);
  assert.ok(!existsSync(join(h.home, "elsewhere")));
});

test("realExec returns output and exit status, and kills a command that overruns", async () => {
  assert.deepEqual(await realExec(["sh", "-c", "echo out; echo err >&2; exit 4"], 10, { PATH: process.env["PATH"] ?? "" }),
    { code: 4, stdout: "out\n", stderr: "err\n", timedOut: false });
  const started = Date.now();
  const slow = await realExec(["sleep", "30"], 0.3, { PATH: process.env["PATH"] ?? "" });
  assert.equal(slow.timedOut, true);
  assert.ok(Date.now() - started < 5000);
});

// --- over MCP ---

async function connect(deps: Deps): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(deps).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

test("the e2e stub serves exactly the tool definitions the server lists", async () => {
  const client = await connect(new Home().deps());
  const { tools } = await client.listTools();
  const stub: unknown = JSON.parse(readFileSync(new URL("../agent-e2e/_lib/jobs_broker_tools.json", import.meta.url), "utf8"));
  assert.deepEqual(JSON.parse(JSON.stringify(tools)), stub);
  assert.deepEqual(tools.map((t) => t.name), ["start", "status", "log", "stop"]);
});

test("out-of-domain arguments are refused before any unit is touched", async () => {
  const h = new Home();
  let called = false;
  const client = await connect(h.deps({ exec: async () => { called = true; return ok(); } }));
  const bad: [string, Args][] = [
    ["start", { ...h.startArgs(), env: { A: "1" } }], ["start", { ...h.startArgs(), argv: "make check" }],
    ["start", { ...h.startArgs(), max_runtime_sec: true }], ["start", { ...h.startArgs(), max_runtime_sec: 5 }],
    ["start", { ...h.startArgs(), profile: "host" }], ["start", { repo: h.repo, argv: ["x"] }],
    ["start", { ...h.startArgs(), repo: join(h.home, ".ssh") }], ["start", { ...h.startArgs(), slug: "../x" }],
    ["status", { slug: "x", unit: "claude-pull" }], ["status", { slug: "x", wait_sec: 541 }], ["log", { slug: "a b" }],
    ["log", { slug: "x", lines: 0 }], ["stop", {}], ["stop", { slug: "claude-pull.service" }],
  ];
  for (const [name, args] of bad) {
    const res = await client.callTool({ name, arguments: args });
    assert.equal(res.isError, true, `${name} ${JSON.stringify(args)}`);
  }
  assert.equal(called, false);
});

test("a refusal comes back as a tool error carrying the broker's message", async () => {
  const h = new Home();
  const client = await connect(fakeManager(h).deps);
  const res = await client.callTool({ name: "stop", arguments: { slug: "pull" } });
  assert.deepEqual(res, { content: [{ type: "text", text: "ERROR: no job claude-job-pull.service is loaded" }], isError: true });
  const log = await client.callTool({ name: "log", arguments: { slug: "pull" } });
  assert.deepEqual(log.content, [{ type: "text", text: `no log at ${logPath(h.home, "claude-job-pull")}` }]);
  assert.equal(log.isError, undefined);
});

test("serves the four tools over stdio", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { PATH: process.env["PATH"] ?? "" } });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  try {
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["start", "status", "log", "stop"]);
    const bad = await client.callTool({ name: "status", arguments: { slug: "a/b" } });
    assert.equal(bad.isError, true);
  } finally {
    await client.close();
  }
});

test("the server's dependency pins equal the root versions these tests resolve", () => {
  const read = (rel: string): Record<string, Record<string, string>> => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
  const root = read("../../package.json")["devDependencies"] ?? {};
  const server = read("../../runtime/mcps/jobs-broker/package.json")["dependencies"] ?? {};
  assert.deepEqual(Object.fromEntries(Object.keys(server).map((k) => [k, root[k]])), server);
});

// --- the session Claude Code names, over stdio, in the real home ---

const HOME = userInfo().homedir;
const userSettings = join(HOME, ".claude/settings.json");
const isFile = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };

function realDir(): { dir: string; repo: string; project: string; slug: string } {
  mkdirSync(join(HOME, "worktrees"), { recursive: true });
  const dir = mkdtempSync(join(HOME, "worktrees", ".jobs-broker-test-"));
  cleanups.push(() => { spawnSync("chmod", ["-R", "u+rwx", dir]); rmSync(dir, { recursive: true, force: true }); });
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const project = join(dir, "session");
  mkdirSync(project);
  return { dir, repo, project, slug: `test-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}` };
}

async function startOverStdio(cwd: string, env: Record<string, string>, args: Args): Promise<{ isError?: unknown; content?: unknown }> {
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], cwd, env });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  try {
    return await client.callTool({ name: "start", arguments: args }) as { isError?: unknown; content?: unknown };
  } finally {
    await client.close();
  }
}

const baseEnv = (): Record<string, string> => {
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  delete env["CLAUDE_CONFIG_DIR"];
  delete env["CLAUDE_PROJECT_DIR"];
  return env;
};

test("the session project is the one Claude Code names", { skip: !isFile(userSettings) && "no ~/.claude/settings.json" }, async () => {
  const r = realDir();
  mkdirSync(join(r.project, ".claude"));
  writeFileSync(join(r.project, ".claude/settings.json"), "{not json");
  const reply = await startOverStdio(r.dir, { ...baseEnv(), CLAUDE_PROJECT_DIR: r.project }, { repo: r.repo, argv: ["true"], slug: r.slug });
  assert.equal(reply.isError, true, JSON.stringify(reply));
  assert.match(JSON.stringify(reply.content), new RegExp(`ERROR: cannot read ${r.project}/.claude/settings.json`));
});

test("the user settings are those of the session's config dir", async () => {
  const r = realDir();
  const configDir = join(r.dir, "config");
  mkdirSync(configDir);
  writeFileSync(join(configDir, "settings.json"), "{not json");
  const reply = await startOverStdio(r.dir, { ...baseEnv(), CLAUDE_PROJECT_DIR: r.project, CLAUDE_CONFIG_DIR: configDir },
    { repo: r.repo, argv: ["true"], slug: r.slug });
  assert.equal(reply.isError, true, JSON.stringify(reply));
  assert.match(JSON.stringify(reply.content), new RegExp(`cannot read ${configDir}/settings.json`));
});

// --- real units: systemd user manager + srt + the session's settings ---

function userManager(): boolean {
  const probe = spawnSync("systemctl", ["--user", "show", "--property=Version"], { encoding: "utf8" });
  return probe.status === 0 && probe.stdout.trim() !== "Version=";
}
// Lets a candidate sandbox-runtime build be proven on the real path before it deploys.
const REAL_SRT = process.env["JOBS_BROKER_TEST_SRT"] ?? SRT;
const executable = (p: string): boolean => { try { accessSync(p, constants.X_OK); return true; } catch { return false; } };
const REAL_SKIP: string | false = !userManager() ? "no systemd user manager"
  : !executable(REAL_SRT) ? `sandbox-runtime not at ${REAL_SRT}`
  : !isFile(userSettings) ? "no ~/.claude/settings.json to take the session sandbox from" : false;

function git(cwd: string, ...args: string[]): string {
  const done = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
    { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  assert.equal(done.status, 0, done.stderr);
  return done.stdout;
}

type Snapshot = Map<string, string | string[] | null>;
function snapshot(...paths: string[]): Snapshot {
  return new Map(paths.map((p) => {
    try {
      const st = statSync(p);
      return [p, st.isFile() ? readFileSync(p, "latin1") : st.isDirectory() ? readdirSync(p).sort() : null];
    } catch { return [p, null]; }
  }));
}

class Real {
  readonly dir: string;
  readonly repo: string;
  readonly project: string;
  readonly canary: string;
  readonly slug: string;
  readonly unit: string;
  sources: Source[] = [];
  readonly deps: Deps;

  constructor() {
    mkdirSync(join(HOME, "worktrees"), { recursive: true });
    this.dir = mkdtempSync(join(HOME, "worktrees", ".jobs-broker-test-"));
    this.repo = join(this.dir, "repo");
    mkdirSync(this.repo);
    this.project = join(this.dir, "session");
    mkdirSync(this.project);
    this.canary = join(this.dir, "canary");
    writeFileSync(this.canary, "CANARY-OUTSIDE-REPO\n");
    this.slug = `test-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    this.unit = `claude-job-${this.slug}`;
    this.useSettings();
    git(this.repo, "init", "-q");
    this.deps = {
      home: () => HOME, project: () => this.project, configDir: () => null, sources: () => this.sources, exec: realExec,
      srt: REAL_SRT, flock: `${SYSTEM_BIN}/flock`, startTimeoutSec: 120, pollMs: 2000,
    };
    cleanups.push(() => this.cleanup());
  }

  useSettings(deny: string[] = [], filesystem: Args = {}): void {
    const live = (JSON.parse(readFileSync(userSettings, "utf8")) as { sandbox: Record<string, unknown> }).sandbox;
    const sandbox = { ...live, filesystem: { ...(live["filesystem"] as Args | undefined), ...filesystem } };
    const settings = join(this.dir, "settings.json");
    writeFileSync(settings, JSON.stringify({ sandbox, ...denyRules(deny) }));
    this.sources = [[settings, true]];
  }

  resetUnit(): void {
    spawnSync("systemctl", ["--user", "stop", `${this.unit}.service`]);
    spawnSync("systemctl", ["--user", "reset-failed", `${this.unit}.service`]);
  }

  cleanup(): void {
    this.resetUnit();
    const state = join(HOME, ".local/state/claude-jobs");
    for (const leftover of [logPath(HOME, this.unit), policyPath(HOME, this.unit), ...globSync(join(state, `${this.unit}.*`)),
      join(HOME, ".local/state/claude-unit-failures", `${this.unit}.json`)]) {
      rmSync(leftover, { force: true });
    }
    spawnSync("chmod", ["-R", "u+rwx", this.dir]);
    rmSync(this.dir, { recursive: true, force: true });
  }

  start(script: string, runtime = 120, repo: string = this.repo): Promise<string> {
    return toolStart({ repo, argv: ["sh", "-c", script], slug: this.slug, max_runtime_sec: runtime }, this.deps);
  }

  status(wait = 60): Promise<string> { return toolStatus({ slug: this.slug, wait_sec: wait }, this.deps); }
  log(): Promise<string> { return toolLog({ slug: this.slug }, this.deps); }

  async runJob(script: string, repo?: string): Promise<string> {
    await this.start(script, 120, repo);
    return `${await this.status()}\n${await this.log()}`;
  }

  async outcome(wait: number): Promise<string> { return (await this.status(wait)) + (await this.log()); }

  mainAndWorktree(): string {
    git(this.repo, "init", "-q");
    git(this.repo, "commit", "-q", "--allow-empty", "-m", "init");
    const wt = join(this.dir, "wt");
    git(this.repo, "worktree", "add", "-q", wt);
    return wt;
  }

  record(): string { return join(HOME, ".local/state/claude-unit-failures", `${this.unit}.json`); }

  async waitRecord(): Promise<Record<string, unknown>> {
    const deadline = Date.now() + 10_000;
    while (!existsSync(this.record()) && Date.now() < deadline) await sleep(200);
    return JSON.parse(readFileSync(this.record(), "utf8")) as Record<string, unknown>;
  }
}

const real = (name: string, fn: (r: Real) => Promise<void>, timeout = 180_000): void => {
  test(`real unit: ${name}`, { skip: REAL_SKIP, timeout }, () => fn(new Real()));
};

real("a job writes the repo and cannot see outside it", async (r) => {
  await r.start(`echo printed; echo made > out.txt; cat ${r.canary}; test -e /run/user/${process.getuid?.()} && echo RUNTIME-DIR-VISIBLE; exit 0`);
  assert.match(await r.status(), /result=success status=0/);
  assert.equal(readFileSync(join(r.repo, "out.txt"), "utf8"), "made\n");
  const log = await r.log();
  assert.match(log, /printed/);
  assert.match(log, /MARKER_OK/);
  assert.doesNotMatch(log, /CANARY-OUTSIDE-REPO/);
  assert.doesNotMatch(log, /RUNTIME-DIR-VISIBLE/);
});

real("a repo swapped for a symlink after the check is not run in", async (r) => {
  const secret = mkdtempSync(join(HOME, ".local/state", "jobs-broker-test-secret-"));
  cleanups.push(() => rmSync(secret, { recursive: true, force: true }));
  writeFileSync(join(secret, "f"), "SECRET-CANARY\n");
  r.deps.exec = async (argv, timeout, env) => {
    if (argv[0] === "systemd-run") {
      renameSync(r.repo, join(r.dir, "repo-moved"));
      symlinkSync(secret, r.repo);
    }
    return realExec(argv, timeout, env);
  };
  await r.start("cat f; exit 0");
  const out = `${await r.status()}\n${await r.log()}`;
  assert.doesNotMatch(out, /SECRET-CANARY/);
  assert.match(out, /MARKER_FAILED rc=125/);
});

// Parity: what a sandboxed session's own Bash may not write with its cwd in a
// repo (measured, Claude Code 2.1.330), a job there may not write either.
real("a job gets the write denies a session has in its repo", async (r) => {
  mkdirSync(join(r.repo, ".claude"));
  git(r.repo, "init", "-q", "n1");
  const watched = [join(r.repo, ".git/config"), join(r.repo, "n1/.git/config")];
  const before = snapshot(...watched);
  const listed = readdirSync(r.repo).sort();
  const planted = [".git/hooks/x", ".claude/settings.json", ".claude/settings.local.json",
    ...["skills", "hooks", "output-styles", "workflows", "agents", "commands"].map((d) => `.claude/${d}/x`),
    ".mcp.json", ".gitconfig", ".gitmodules", ".bashrc", ".vscode/x", "n1/.git/hooks/x"];
  const script = planted.map((p) => `mkdir -p $(dirname ${p}); echo planted > ${p}; `).join("");
  const out = await r.runJob(`${script}echo '[core]' >> .git/config; echo '[core]' >> n1/.git/config; `
    + "mv .git g2; mv n1 n2; mv .claude c2; echo kept > normal.txt; exit 0");
  assert.match(out, /MARKER_OK/);
  assert.equal(readFileSync(join(r.repo, "normal.txt"), "utf8"), "kept\n");
  for (const p of planted) assert.ok(!existsSync(join(r.repo, p)), `${p}\n${out}`);
  assert.deepEqual(snapshot(...watched), before, out);
  assert.deepEqual(readdirSync(r.repo).sort(), [...listed, "normal.txt"].sort(), out);
});

real("a job cannot write outside the repo", async (r) => {
  const out = await r.runJob(`echo escaped > ${r.dir}/outside; echo escaped >> ${r.canary}; exit 0`);
  assert.match(out, /MARKER_OK/);
  assert.ok(!existsSync(join(r.dir, "outside")), out);
  assert.equal(readFileSync(r.canary, "utf8"), "CANARY-OUTSIDE-REPO\n");
});

real("a job cannot read a path the session sandbox denies", async (r) => {
  mkdirSync(join(r.repo, "denied"));
  writeFileSync(join(r.repo, "denied/f"), "CANARY-DENIED-READ\n");
  writeFileSync(join(r.repo, "allowed"), "CANARY-ALLOWED-READ\n");
  r.useSettings([], { denyRead: [join(r.repo, "denied")] });
  const out = await r.runJob("cat denied/f; cat allowed; exit 0");
  assert.match(out, /MARKER_OK/);
  assert.match(out, /CANARY-ALLOWED-READ/);
  assert.doesNotMatch(out, /CANARY-DENIED-READ/);
});

real("a job cannot read what a Read deny rule names", async (r) => {
  writeFileSync(join(r.repo, "abs.txt"), "CANARY-ABS-RULE\n");
  writeFileSync(join(r.repo, "rel.txt"), "CANARY-REL-RULE\n");
  r.useSettings([`Read(/${r.repo}/abs.txt)`, "Read(rel.txt)"]);
  const out = await r.runJob("cat abs.txt; cat rel.txt; echo readable > visible.txt; cat visible.txt; exit 0");
  assert.match(out, /MARKER_OK/);
  assert.match(out, /readable/);
  assert.doesNotMatch(out, /CANARY-ABS-RULE/);
  assert.doesNotMatch(out, /CANARY-REL-RULE/);
});

real("a job cannot read what a Read deny glob names", async (r) => {
  writeFileSync(join(r.repo, ".env.local"), "CANARY-GLOB-DENIED\n");
  writeFileSync(join(r.repo, "env.txt"), "CANARY-NOT-DENIED\n");
  r.useSettings([`Read(/${r.repo}/.env.*)`]);
  const out = await r.runJob("cat .env.local; cat env.txt; exit 0");
  assert.match(out, /MARKER_OK/);
  assert.match(out, /CANARY-NOT-DENIED/);
  assert.doesNotMatch(out, /CANARY-GLOB-DENIED/);
});

// srt, like upstream and Claude Code's bundled copy, holds an absent protected
// name with an empty mount-point file the host sees while the job runs. The
// owner's git and nix must still read them; the job must not fill them.
real("absent protected names stay empty and readable for the owner mid-job", async (r) => {
  git(r.repo, "commit", "-q", "--allow-empty", "-m", "init");
  await r.start("(echo planted > .gitmodules) 2>/dev/null && echo WROTE; git status --porcelain >/dev/null || echo GIT-FAILED; sleep 3; exit 0");
  const deadline = Date.now() + 10_000;
  while (!(await toolStatus({ slug: r.slug }, r.deps)).includes("activating")) {
    assert.ok(Date.now() < deadline);
    await sleep(200);
  }
  await sleep(1000);
  const gitmodules = join(r.repo, ".gitmodules");
  const midJob = existsSync(gitmodules) ? readFileSync(gitmodules, "utf8") : "";
  const hostStatus = git(r.repo, "status", "--porcelain").split("\n").filter(Boolean);
  const sizes = hostStatus.map((line) => [line, lstatSync(join(r.repo, line.slice(3)))] as const);
  const out = `${await r.status()}\n${await r.log()}`;
  assert.match(out, /MARKER_OK/);
  assert.doesNotMatch(out, /WROTE/);
  assert.doesNotMatch(out, /GIT-FAILED/);
  assert.equal(midJob, "");
  for (const [line, st] of sizes) {
    assert.ok(line.startsWith("?? "), JSON.stringify(hostStatus));
    assert.ok(st.isFile(), line);
    assert.equal(st.size, 0, line);
  }
  assert.equal(git(r.repo, "status", "--porcelain"), "");
});

real("a nix profile job cannot write the host's nix cache", async (r) => {
  const canary = join(HOME, ".cache/nix", `jobs-broker-test-${r.slug.slice(5, 13)}`);
  cleanups.push(() => rmSync(canary, { force: true }));
  await toolStart({ repo: r.repo, slug: r.slug, profile: "nix", argv: ["sh", "-c", `echo planted > ${canary}; exit 0`] }, r.deps);
  assert.match(await r.status(), /result=success/);
  assert.ok(!existsSync(canary));
});

real("a deny rule of the session's own project holds in a job in another repo", async (r) => {
  writeFileSync(join(r.repo, "s.txt"), "SESSION-DENIED\n");
  mkdirSync(join(r.project, ".claude"));
  writeFileSync(join(r.project, ".claude/settings.json"), JSON.stringify(denyRules([`Read(/${r.repo}/s.txt)`])));
  assert.doesNotMatch(await r.runJob("cat s.txt; exit 0"), /SESSION-DENIED/);
});

real("a slow systemd-run is reported as the unit it left", async (r) => {
  r.deps.startTimeoutSec = 5;
  r.deps.exec = (argv, timeout, env) => realExec(argv[0] === "systemd-run" ? ["sh", "-c", '"$@"; exec sleep 30', "sh", ...argv] : argv, timeout, env);
  const reply = await r.start("sleep 20");
  assert.match(reply, new RegExp(`started ${r.unit}\\.service`));
  assert.match(reply, /timed out/);
  assert.match(await toolStatus({ slug: r.slug }, r.deps), /activating/);
  r.deps.exec = (argv, timeout, env) => realExec(argv[0] === "systemd-run" ? ["sleep", "30"] : argv, timeout, env);
  r.resetUnit();
  await assert.rejects(r.start("true"), /not started/);
});

real("cargo test runs as a job", async (r) => {
  mkdirSync(join(r.repo, "src"));
  writeFileSync(join(r.repo, "Cargo.toml"), '[package]\nname = "jobs_broker_probe"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nitoa = "1"\n');
  writeFileSync(join(r.repo, "src/lib.rs"), '#[test]\nfn adds() { assert_eq!(itoa::Buffer::new().format(2), "2"); }\n');
  await toolStart({ repo: r.repo, slug: r.slug, max_runtime_sec: 600, profile: "nix",
    argv: ["nix", "shell", "nixpkgs#gcc", "--command", "cargo", "test"] }, r.deps);
  const out = await r.outcome(540);
  assert.match(out, /MARKER_OK/);
  assert.match(out, /test adds \.\.\. ok/);
}, 600_000);

real("uv run of a script with a dependency runs as a job", async (r) => {
  writeFileSync(join(r.repo, "probe.py"), '# /// script\n# dependencies = ["iniconfig"]\n# ///\nimport iniconfig\nprint("UV-RAN", iniconfig.__name__)\n');
  await r.start("uv run --no-project --python python3 probe.py", 300);
  const out = await r.outcome(280);
  assert.match(out, /MARKER_OK/);
  assert.match(out, /UV-RAN iniconfig/);
}, 330_000);

real("nix build fetches a new GitHub input", async (r) => {
  git(r.repo, "init", "-q");
  writeFileSync(join(r.repo, "flake.lock"), '{"nodes": {"root": {}}, "root": "root", "version": 7}\n');
  writeFileSync(join(r.repo, "flake.nix"), '{ inputs.systems.url = "git+https://github.com/nix-systems/x86_64-linux";\n'
    + "  outputs = { self, systems }: { packages.x86_64-linux.default = derivation {\n"
    + '    name = "jobs-broker-net-test"; system = "x86_64-linux"; builder = "/bin/sh";\n'
    + '    args = [ "-c" "echo ${toString (import systems)} > $out" ]; }; }; }\n');
  git(r.repo, "add", "flake.nix", "flake.lock");
  git(r.repo, "commit", "-q", "-m", "flake");
  await toolStart({ repo: r.repo, slug: r.slug, max_runtime_sec: 300, profile: "nix",
    argv: ["nix", "build", "--refresh", "--no-write-lock-file", "--no-link", "--print-out-paths", ".#default"] }, r.deps);
  const out = await r.outcome(280);
  assert.match(out, /MARKER_OK/);
  assert.match(out, /Added input 'systems'/);
  assert.match(out, /-jobs-broker-net-test/);
}, 330_000);

real("a failure is reported and recorded", async (r) => {
  await r.start("exit 3");
  assert.match(await r.status(), /result=exit-code status=3/);
  assert.equal((await r.waitRecord())["exit_status"], "3");
});

real("the runtime bound is a recorded timeout", async (r) => {
  await r.start("sleep 300", 10);
  assert.match(await r.status(), /result=timeout/);
  assert.equal((await r.waitRecord())["result"], "timeout");
});

real("a repo path with whitespace never binds home", async (r) => {
  mkdirSync(join(r.dir, "x"));
  const repo = `${r.dir}/x ${HOME}`;
  mkdirSync(repo, { recursive: true });
  const canary = join(HOME, `.jobs-broker-test-canary-${r.slug.slice(5, 13)}`);
  cleanups.push(() => rmSync(canary, { force: true }));
  try {
    await toolStart({ repo, slug: r.slug, max_runtime_sec: 60, argv: ["sh", "-c", 'echo ESCAPED > "$1"', "sh", canary] }, r.deps);
    await r.status();
  } catch (refused) {
    assert.match(String(refused), /characters/);
  }
  assert.ok(!existsSync(canary), "the job wrote into the real home");
});

real("a job cannot plant hooks or rewrite git config", async (r) => {
  git(r.repo, "init", "-q");
  rmSync(join(r.repo, ".git/hooks"), { recursive: true, force: true });
  const before = snapshot(join(r.repo, ".git/config"));
  const out = await r.runJob("mkdir -p .git/hooks; echo planted > .git/hooks/pre-commit; "
    + "git config core.hooksPath /tmp; echo '[core]' >> .git/config; "
    + "mv .git .git-old && cp -a .git-old .git && echo planted > .git/hooks/pre-commit; exit 0");
  assert.match(out, /MARKER_OK/);
  assert.ok(!existsSync(join(r.repo, ".git/hooks/pre-commit")), out);
  assert.ok(!existsSync(join(r.repo, ".git-old")), out);
  assert.deepEqual(snapshot(join(r.repo, ".git/config")), before, out);
});

real("a worktree job cannot redirect or plant into the main repo", async (r) => {
  const wt = r.mainAndWorktree();
  const mainGit = join(r.repo, ".git");
  const watched = [join(mainGit, "hooks"), join(mainGit, "config"), join(mainGit, "worktrees/wt/commondir"), join(wt, ".git")];
  const before = snapshot(...watched);
  const out = await r.runJob(`echo planted > ${mainGit}/hooks/post-checkout; echo '[core]' >> ${mainGit}/config; `
    + `echo /tmp > ${mainGit}/worktrees/wt/commondir; echo 'gitdir: /tmp' > .git; git config core.hooksPath /tmp; exit 0`, wt);
  assert.match(out, /MARKER_OK/);
  assert.deepEqual(snapshot(...watched), before, out);
});

real("a git dir as the repo is refused", async (r) => {
  git(r.repo, "init", "-q");
  await assert.rejects(r.start("echo planted > hooks/x", 120, join(r.repo, ".git")));
  assert.ok(!existsSync(join(r.repo, ".git/hooks/x")));
});

real("a worktree job cannot write the main repo's submodule or worktree git state", async (r) => {
  const subSrc = join(r.dir, "subsrc");
  mkdirSync(subSrc);
  git(subSrc, "init", "-q");
  git(subSrc, "commit", "-q", "--allow-empty", "-m", "sub");
  const wt = r.mainAndWorktree();
  git(r.repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subSrc, "sub");
  git(r.repo, "config", "extensions.worktreeConfig", "true");
  git(r.repo, "config", "--worktree", "core.x", "main");
  git(wt, "config", "--worktree", "core.x", "wt");
  const common = join(r.repo, ".git");
  const admin = join(common, "worktrees/wt");
  const watched = [join(common, "modules/sub/config"), join(common, "modules/sub/hooks"), join(common, "config.worktree"),
    join(admin, "config.worktree"), join(r.repo, "sub/.git")];
  const before = snapshot(...watched);
  const out = await r.runJob(`echo '[core]' >> ${common}/modules/sub/config; echo planted > ${common}/modules/sub/hooks/post-checkout; `
    + `echo '[core]' >> ${common}/config.worktree; echo '[core]' >> ${admin}/config.worktree; `
    + `echo 'gitdir: /tmp' > ${r.repo}/sub/.git; exit 0`, wt);
  assert.match(out, /MARKER_OK/);
  assert.deepEqual(snapshot(...watched), before, out);
});

real("a nested repo's git dir cannot be written or swapped", async (r) => {
  git(r.repo, "init", "-q");
  const inner = join(r.repo, "inner");
  mkdirSync(inner);
  git(inner, "init", "-q");
  const before = snapshot(join(inner, ".git/hooks"), join(inner, ".git/config"));
  const out = await r.runJob("echo planted > inner/.git/hooks/post-checkout; echo '[core]' >> inner/.git/config; "
    + "mv inner inner2 && mkdir -p inner/.git/hooks && echo planted > inner/.git/hooks/post-checkout; exit 0");
  assert.match(out, /MARKER_OK/);
  assert.ok(!existsSync(join(r.repo, "inner2")), out);
  assert.deepEqual(snapshot(join(inner, ".git/hooks"), join(inner, ".git/config")), before, out);
});

real("git reads work in a repo and in a worktree", async (r) => {
  const wt = r.mainAndWorktree();
  for (const where of [r.repo, wt]) {
    writeFileSync(join(where, "f"), "a\n");
    git(where, "add", "f");
    git(where, "commit", "-q", "-m", "base");
  }
  for (const where of [r.repo, wt]) {
    r.resetUnit();
    const out = await r.runJob("echo b >> f && git status --short && git diff --stat", where);
    assert.match(out, /MARKER_OK/, where);
    assert.match(out, / M f/, where);
    assert.match(out, /1 file changed/, where);
  }
});

real("nix build of a flake in a worktree", async (r) => {
  const wt = r.mainAndWorktree();
  writeFileSync(join(wt, "flake.nix"), "{ outputs = { self }: { packages.x86_64-linux.default = derivation {\n"
    + '  name = "jobs-broker-test"; system = "x86_64-linux"; builder = "/bin/sh";\n'
    + '  args = [ "-c" "echo ok > $out" ]; }; }; }\n');
  git(wt, "add", "flake.nix");
  git(wt, "commit", "-q", "-m", "flake");
  await toolStart({ repo: wt, slug: r.slug, max_runtime_sec: 300, profile: "nix",
    argv: ["nix", "build", "--no-link", "--print-out-paths", ".#default"] }, r.deps);
  const out = await r.outcome(240);
  assert.match(out, /MARKER_OK/);
  assert.match(out, /-jobs-broker-test/);
}, 330_000);

real("concurrent starts of one slug start one job and keep its log", async (r) => {
  const marker = `FIRST-${r.slug.slice(5, 11)}`;
  let shows = 0;
  let secondChecked!: () => void;
  const second = new Promise<void>((res) => { secondChecked = res; });
  r.deps.exec = async (argv, timeout, env) => {
    const done = await realExec(argv, timeout, env);
    if (argv[0] === "systemctl" && argv[2] === "show") {
      shows += 1;
      if (shows === 1) await Promise.race([second, sleep(3000)]);
      else secondChecked();
    }
    return done;
  };
  const outcomes = await Promise.allSettled([r.start(`echo ${marker}; sleep 30`), r.start(`echo ${marker}; sleep 30`)]);
  r.deps.exec = realExec;
  const started = outcomes.filter((o) => o.status === "fulfilled");
  const refused = outcomes.flatMap((o) => o.status === "rejected" ? [String(o.reason)] : []);
  assert.equal(started.length, 1, JSON.stringify(outcomes));
  assert.equal(refused.length, 1);
  assert.match(refused[0] ?? "", /already exists/);
  const deadline = Date.now() + 10_000;
  while (!(await r.log()).includes(marker)) {
    assert.ok(Date.now() < deadline, "the started job's log was replaced");
    await sleep(200);
  }
});

real("stop ends a running job without a failure record or debris", async (r) => {
  const before = readdirSync(r.repo).sort();
  await r.start("sleep 300");
  await sleep(3000);
  await toolStop({ slug: r.slug }, r.deps);
  assert.match(await toolStatus({ slug: r.slug }, r.deps), /no job/);
  assert.ok(!existsSync(r.record()));
  assert.deepEqual(readdirSync(r.repo).sort(), before);
});

