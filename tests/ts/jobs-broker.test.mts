// node --test 'tests/ts/jobs-broker*.test.mts'
//
// runtime/mcps/jobs-broker: every case of jobs-broker-fixtures/cases.mts
// through the real server with fake systemctl/systemd-run, the unit argv and
// srt policy of a plain start in full, the wrapper's log markers, and the
// entry point over stdio. The sandbox a real unit applies is measured by
// running real jobs, which needs a user manager and srt; see RealUnit below.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import type { Client } from "@modelcontextprotocol/client";

import { defaults } from "../../runtime/mcps/jobs-broker/server.mts";
import { CASES, type Host, type Lists, SANDBOX, writeJson } from "./jobs-broker-fixtures/cases.mts";
import { connect, connectWith, textOf } from "./_lib/mcp.mts";

const ROOT = join(import.meta.dirname, "../..");
const SERVER = join(ROOT, "runtime/mcps/jobs-broker/server.mts");
const WRAPPER = join(ROOT, "runtime/mcps/jobs-broker/job-wrapper.sh");
const VERIFY = join(ROOT, "runtime/mcps/lib/verify-binds.sh");
const RECORDER = join(ROOT, "runtime/scripts/record-user-unit-failure");
const FIXTURES = join(import.meta.dirname, "jobs-broker-fixtures");
const WRAPPER_TEXT = readFileSync(WRAPPER, "utf8");
const VERIFY_TEXT = readFileSync(VERIFY, "utf8");
const SYS = "/run/current-system/sw/bin";
const tool = (name: string): string => [`${SYS}/${name}`, `/usr/bin/${name}`, `/bin/${name}`].find((p) => existsSync(p))!;

const dir = realpathSync(mkdtempSync(join(tmpdir(), "jobs-broker-test-")));
after(() => rmSync(dir, { recursive: true, force: true }));

/** One host at a fixed path, rebuilt from scratch for every case, so one server serves them all. */
function hostAt(root: string): Host & { reset: () => void } {
  const home = join(root, "home");
  const h = {
    home, repo: join(home, "Repos/main"), project: join(home, "Repos/session"),
    configDir: join(home, "config"), managedDir: join(root, "etc-claude-code"), bin: join(root, "bin"),
  };
  const reset = (): void => {
    for (const d of [home, h.managedDir, h.bin]) rmSync(d, { recursive: true, force: true });
    for (const d of ["Repos/main/.git", "Repos/session", "worktrees/wt", ".ssh", ".config/git", ".claude"]) mkdirSync(join(home, d), { recursive: true });
    writeFileSync(join(h.repo, ".git/config"), "");
    writeJson(join(h.configDir, "settings.json"), { sandbox: SANDBOX });
    mkdirSync(join(h.bin, "calls"), { recursive: true });
    symlinkSync(join(FIXTURES, "systemctl.sh"), join(h.bin, "systemctl"));
    symlinkSync(join(FIXTURES, "systemd-run.sh"), join(h.bin, "systemd-run"));
    symlinkSync(tool("flock"), join(h.bin, "flock"));
  };
  reset();
  return { ...h, reset };
}

const depsOf = (h: Host, over: object = {}) => ({
  home: h.home, user: "u", bin: h.bin, managedDir: h.managedDir, project: h.project, configDir: h.configDir, startTimeoutSec: 1, ...over,
});

/** The host calls so far, oldest first, each as its argv. */
function calls(h: Host): string[][] {
  const d = join(h.bin, "calls");
  return readdirSync(d).sort().map((f) => readFileSync(join(d, f), "utf8").split("\0").slice(0, -1));
}
const verbs = (h: Host): string[] => calls(h).map((c) => (c[0] === "systemctl" ? c[2]! : c[0]!));
const startedArgv = (h: Host): string[] => calls(h).find((c) => c[0] === "systemd-run")!.slice(1);
const propsOf = (argv: string[]): string[] => argv.flatMap((a, i) => (argv[i - 1] === "-p" ? [a] : []));
const jobState = (h: Host, file: string): string => join(h.home, ".local/state/claude-jobs", file);
const ident = (p: string): string => {
  const st = statSync(p, { bigint: true });
  return `${st.dev}:${st.ino}`;
};

function listsOf(h: Host): Lists {
  const policy = JSON.parse(readFileSync(jobState(h, "claude-job-check.srt.json"), "utf8"));
  return {
    denyRead: policy.filesystem.denyRead, denyWrite: policy.filesystem.denyWrite, allowWrite: policy.filesystem.allowWrite, allowRead: policy.filesystem.allowRead,
    deniedDomains: policy.network.deniedDomains, allowedDomains: policy.network.allowedDomains, props: propsOf(startedArgv(h)),
  };
}

describe("the decision table", () => {
  const h = hostAt(join(dir, "table"));
  let client: Client;
  before(async () => {
    client = await connectWith(SERVER, depsOf(h));
  });
  after(() => client.close());

  for (const c of CASES) {
    test(c.name, async () => {
      h.reset();
      c.setup?.(h);
      const res = await client.callTool({ name: c.tool, arguments: c.args(h) });
      const body = textOf(res);
      if (c.refuse) {
        assert.equal(res.isError, true, body);
        assert.match(body, c.refuse);
      } else {
        assert.equal(res.isError, undefined, body);
        if (c.reply) assert.match(body, c.reply);
      }
      if (c.calls) assert.deepEqual(verbs(h), c.calls);
      if (c.tool === "start" && !c.refuse) {
        const got = listsOf(h);
        for (const [key, want] of Object.entries(c.has?.(h) ?? {}) as Array<[keyof Lists, string[]]>) {
          for (const v of want) assert.ok(got[key].includes(v), `${key} lacks ${v}: ${JSON.stringify(got[key])}`);
        }
        for (const [key, banned] of Object.entries(c.lacks?.(h) ?? {}) as Array<[keyof Lists, string[]]>) {
          for (const v of banned) assert.ok(!got[key].includes(v), `${key} has ${v}`);
        }
      }
      if (c.log) assert.match(readFileSync(jobState(h, "claude-job-check.log"), "utf8"), c.log);
    });
  }
});

describe("a plain start", () => {
  const h = hostAt(join(dir, "plain"));
  let reply: string;
  before(async () => {
    const client = await connectWith(SERVER, depsOf(h));
    reply = textOf(await client.callTool({ name: "start", arguments: { repo: h.repo, argv: ["make", "check"], slug: "check" } }));
    await client.close();
  });
  const caches = (): string[] => ["cargo", "uv", "npm", "pip", "xdg"].map((n) => join(h.home, ".cache/claude-jobs", n));

  test("runs argv under srt in a hardened oneshot unit, exactly so", () => {
    const log = jobState(h, "claude-job-check.log");
    const policy = jobState(h, "claude-job-check.srt.json");
    const props = [
      "Type=oneshot", "RemainAfterExit=yes", "SuccessExitStatus=143", "TimeoutStartSec=14400",
      `Description=jobs-broker job in ${h.repo}`, `WorkingDirectory=${h.repo}`, `StandardOutput=append:${log}`,
      `ExecStopPost=+${SYS}/python3 ${RECORDER} claude-job-check ${log}`,
      "ProtectSystem=strict", "ProtectHome=tmpfs", "PrivateTmp=yes", "PrivateUsers=self",
      "NoNewPrivileges=yes", "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK",
      "SystemCallFilter=@system-service @mount", "SystemCallErrorNumber=EPERM", "PrivatePIDs=yes",
      "RestrictNamespaces=user mnt pid net", "PrivateIPC=yes", "PrivateDevices=yes",
      "ProtectKernelModules=yes", "ProtectControlGroups=yes", "ProtectClock=yes",
      "LockPersonality=yes", "RestrictRealtime=yes", "RestrictSUIDSGID=yes", "CapabilityBoundingSet=",
      ...["/run/github-app", "/run/dbus", "/run/nscd", "/run/agenix", "/run/agenix.d", "/run/secrets"].map((p) => `InaccessiblePaths=-${p}`),
      `BindPaths=${h.repo}`, ...caches().map((c) => `BindPaths=${c}`),
      `BindReadOnlyPaths=${policy}`, `BindReadOnlyPaths=-${h.home}/.config/git`,
    ];
    const env = [`HOME=${h.home}`, "USER=u", "LOGNAME=u", "LANG=C.UTF-8", `PATH=/etc/profiles/per-user/u/bin:${SYS}`,
      ...["CARGO_HOME", "UV_CACHE_DIR", "npm_config_cache", "PIP_CACHE_DIR", "XDG_CACHE_HOME"].map((v, i) => `${v}=${caches()[i]}`)];
    assert.deepEqual(startedArgv(h), [
      "--user", "--no-block", "--unit=claude-job-check", "--expand-environment=no", ...props.flatMap((p) => ["-p", p]),
      "--", `${SYS}/env`, "-i", ...env, `${SYS}/bash`, "-c", WRAPPER_TEXT, "jobs-broker", "/tmp/claude",
      `${SYS}/sh`, "-c", VERIFY_TEXT, "verify-binds", `${SYS}/stat`, h.repo, ident(h.repo), "--",
      `${SYS}/srt`, "-s", policy, "--", "make", "check",
    ]);
  });

  test("the srt policy: the session's network and read denies, writes only to the repo and job caches", () => {
    const written = jobState(h, "claude-job-check.srt.json");
    assert.equal(statSync(written).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(written, "utf8")), {
      network: { ...SANDBOX.network, deniedDomains: [] },
      filesystem: {
        denyRead: SANDBOX.filesystem.denyRead,
        allowRead: [],
        allowWrite: [h.repo, ...caches()],
        denyWrite: ["~/Repos/main/release.key", ...[".claude/settings.json", ".claude/settings.local.json", ".claude/skills",
          ".claude/hooks", ".claude/output-styles", ".claude/workflows"].map((p) => join(h.repo, p))],
      },
      ripgrep: { command: `${SYS}/rg` },
    });
  });

  test("makes a fresh log and the job caches, and says how to follow the job", () => {
    assert.equal(statSync(jobState(h, "claude-job-check.log")).mode & 0o777, 0o600);
    for (const c of caches()) assert.ok(statSync(c).isDirectory(), c);
    assert.match(reply, /\(profile repo, stopped after 14400s\)\nlog: \S+claude-job-check\.log\n/);
    assert.match(reply, /status slug=check wait_sec<=540; host side: wait-for unit claude-job-check --user$/);
  });
});

test("every path a worktree job binds under the roots is identity-checked by verify-binds", async () => {
  const h = hostAt(join(dir, "binds"));
  const wt = join(h.home, "worktrees/wt");
  const admin = join(h.repo, ".git/worktrees/wt");
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(admin, "commondir"), "../..\n");
  writeFileSync(join(wt, ".git"), `gitdir: ${admin}\n`);
  const client = await connectWith(SERVER, depsOf(h));
  await client.callTool({ name: "start", arguments: { repo: wt, argv: ["true"], slug: "check" } });
  await client.close();
  const argv = startedArgv(h);
  const bound = propsOf(argv).filter((p) => /^Bind(ReadOnly)?Paths=/.test(p)).map((p) => p.replace(/^[^=]+=-?/, ""));
  const underRoots = bound.filter((p) => [join(h.home, "Repos"), join(h.home, "worktrees")].some((r) => p.startsWith(`${r}/`)));
  const at = argv.indexOf(`${SYS}/stat`) + 1;
  const checked = argv.slice(at, argv.indexOf("--", at));
  assert.deepEqual(underRoots.sort(), [h.repo + "/.git", wt]);
  assert.deepEqual(checked, [wt, ident(wt), join(h.repo, ".git"), ident(join(h.repo, ".git"))]);
});

test("two starts of one slug from two servers at once start one job", async () => {
  const h = hostAt(join(dir, "race"));
  writeFileSync(join(h.bin, "show.sleep"), "0.5");
  const clients = await Promise.all([connectWith(SERVER, depsOf(h)), connectWith(SERVER, depsOf(h))]);
  const args = { repo: h.repo, argv: ["true"], slug: "check" };
  const results = await Promise.all(clients.map((c) => c.callTool({ name: "start", arguments: args })));
  await Promise.all(clients.map((c) => c.close()));
  assert.deepEqual(results.map((r) => r.isError ?? false).sort(), [false, true], results.map(textOf).join("\n"));
  assert.match(textOf(results.find((r) => r.isError)!), /claude-job-check\.service already exists/);
  assert.equal(verbs(h).filter((v) => v === "systemd-run").length, 1);
  assert.match(readFileSync(jobState(h, "claude-job-check.log"), "utf8"), /^ran \d+\n$/);
});

describe("job-wrapper.sh", () => {
  const work = mkdtempSync(join(dir, "wrapper-"));
  const argvFor = (want: string, argv: string[]): string[] =>
    ["-c", WRAPPER_TEXT, "jobs-broker", join(work, "tmp"), "/bin/sh", "-c", VERIFY_TEXT, "verify-binds", tool("stat"), work, want, "--", ...argv];
  const wrap = (want: string, ...argv: string[]) => spawnSync("bash", argvFor(want, argv), { encoding: "utf8", timeout: 30_000 });

  test("runs argv after the identity check and ends the log MARKER_OK or MARKER_FAILED rc=N", () => {
    const ok = wrap(ident(work), "echo", "hi");
    assert.deepEqual([ok.status, ok.stdout], [0, "hi\nMARKER_OK\n"]);
    assert.ok(statSync(join(work, "tmp")).isDirectory());
    const bad = wrap(ident(work), "sh", "-c", "exit 3");
    assert.deepEqual([bad.status, bad.stdout], [3, "MARKER_FAILED rc=3\n"]);
  });

  test("the job's own exit 143 is a failure, not a stop", () => {
    const done = wrap(ident(work), "sh", "-c", "exit 143");
    assert.deepEqual([done.status, done.stdout], [1, "MARKER_FAILED rc=143\n"]);
  });

  test("a swapped directory refuses before argv runs", () => {
    const done = wrap("1:1", "touch", join(work, "ran"));
    assert.equal(done.status, 125);
    assert.equal(existsSync(join(work, "ran")), false);
    assert.match(done.stdout, /MARKER_FAILED rc=125\n$/);
  });

  test("a TERM (systemctl stop) reports a stop and exits 143", async () => {
    const child = spawn("bash", argvFor(ident(work), ["sleep", "30"]), {
      detached: true, stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d));
    await new Promise((r) => setTimeout(r, 500));
    process.kill(-child.pid!, "SIGTERM");
    const code = await new Promise((r) => child.on("exit", r));
    assert.equal(code, 143);
    assert.match(out, /^MARKER_FAILED stopped rc=\d+\n$/);
  });
});

test("defaults: the session's project and config dir are the ones Claude Code names", () => {
  const named = defaults({ CLAUDE_PROJECT_DIR: "/p/q", CLAUDE_CONFIG_DIR: "rel/conf" });
  assert.equal(named.project, "/p/q");
  assert.equal(named.configDir, join(process.cwd(), "rel/conf"));
  const unnamed = defaults({});
  assert.equal(unnamed.project, process.cwd());
  assert.equal(unnamed.configDir, join(unnamed.home, ".claude"));
  assert.equal(unnamed.managedDir, "/etc/claude-code");
});

test("server: started through a symlink, lists its four tools with their fields and answers a call", async () => {
  const link = join(dir, "server-link.mts");
  symlinkSync(SERVER, link);
  const client = await connect([link]);
  try {
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map((t) => [t.name, Object.keys(t.inputSchema.properties ?? {}).sort(), [...(t.inputSchema.required ?? [])].sort()]), [
      ["start", ["argv", "max_runtime_sec", "profile", "repo", "slug"], ["argv", "repo", "slug"]],
      ["status", ["slug", "wait_sec"], ["slug"]],
      ["log", ["lines", "slug"], ["slug"]],
      ["stop", ["slug"], ["slug"]],
    ]);
    assert.match(tools.find((t) => t.name === "log")!.description ?? "", /MARKER_OK or MARKER_FAILED rc=N/);
    const slug = `absent-${process.pid}-${Date.now()}`;
    const res = await client.callTool({ name: "log", arguments: { slug } });
    assert.equal(res.isError, undefined, textOf(res));
    assert.match(textOf(res), new RegExp(`^no log at /\\S+/\\.local/state/claude-jobs/claude-job-${slug}\\.log$`));
    const bad = await client.callTool({ name: "stop", arguments: { slug: "../x" } });
    assert.equal(bad.isError, true);
  } finally {
    await client.close();
  }
});
