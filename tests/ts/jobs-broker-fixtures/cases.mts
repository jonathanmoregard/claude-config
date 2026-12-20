// The jobs broker's decision table, from the Python server and its suite:
// per request and host state, refused (the message matches `refuse`) or
// allowed, and then what reaches the srt policy file and the unit's
// properties. tests/ts/jobs-broker.test.mts runs every case through the real
// server with fake systemctl/systemd-run.
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface Host {
  home: string;
  repo: string;
  project: string;
  configDir: string;
  managedDir: string;
  bin: string;
}

export interface Lists {
  denyRead: string[];
  denyWrite: string[];
  allowWrite: string[];
  allowRead: string[];
  deniedDomains: string[];
  allowedDomains: string[];
  /** The unit's -p properties. */
  props: string[];
}

export interface Case {
  name: string;
  tool: "start" | "status" | "log" | "stop";
  args: (h: Host) => Record<string, unknown>;
  setup?: (h: Host) => void;
  /** Refused: isError, and the message matches. */
  refuse?: RegExp;
  /** Allowed: the reply matches. */
  reply?: RegExp;
  has?: (h: Host) => Partial<Lists>;
  lacks?: (h: Host) => Partial<Lists>;
  /** What claude-job-check.log holds afterwards. */
  log?: RegExp;
  /** Exactly these host calls, in order (systemctl verbs, "systemd-run"). */
  calls?: string[];
}

export const SANDBOX = {
  enabled: true,
  autoAllowBashIfSandboxed: true,
  network: { allowedDomains: ["github.com", "cache.nixos.org"], allowAllUnixSockets: true, tlsTerminate: {} },
  filesystem: {
    allowWrite: ["~/Repos", "~/worktrees", "~/.cache/nix", "/srv/other"],
    denyRead: ["/run/dbus", "/tmp/kitty.sock-*"],
    denyWrite: ["~/Repos/main/release.key"],
  },
};

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
}

const userSettings = (h: Host, extra: object = {}): void => writeJson(join(h.configDir, "settings.json"), { sandbox: SANDBOX, ...extra });
const deny = (h: Host, ...rules: unknown[]): void => userSettings(h, { permissions: { deny: rules } });
const start = (over: Record<string, unknown> = {}) => (h: Host) => ({ repo: h.repo, argv: ["make", "check"], slug: "check", ...over });
const slug = (s: unknown) => () => ({ slug: s });
const loaded = (h: Host, active = "active", sub = "exited", exit = "Sat 2026-12-20 10:00:00 UTC"): void =>
  writeFileSync(join(h.bin, "show.txt"), [
    "LoadState=loaded", `ActiveState=${active}`, `SubState=${sub}`, "Result=success", "ExecMainStatus=0",
    "ExecMainStartTimestamp=Sat 2026-12-20 09:00:00 UTC", `ExecMainExitTimestamp=${exit}`, "",
  ].join("\n"));
const logFile = (h: Host, unit = "claude-job-check") => join(h.home, ".local/state/claude-jobs", `${unit}.log`);
const gitDir = (path: string): void => {
  for (const d of ["objects", "refs", "hooks"]) mkdirSync(join(path, d), { recursive: true });
  writeFileSync(join(path, "HEAD"), "ref: refs/heads/main\n");
};

const refusedRepos: Array<[string, (h: Host) => string, RegExp, ((h: Host) => void)?]> = [
  ["home itself", (h) => h.home, /not inside/],
  ["~/Repos", (h) => join(h.home, "Repos"), /not inside/],
  ["~/worktrees", (h) => join(h.home, "worktrees"), /not inside/],
  ["~/.ssh", (h) => join(h.home, ".ssh"), /not inside/],
  ["/etc", () => "/etc", /not inside/],
  ["a relative path", () => "Repos/main", /absolute/],
  ["an empty path", () => "", /absolute/],
  ["a path with ..", (h) => `${h.repo}/../../.ssh`, /absolute/],
  ["an absent directory", (h) => join(h.home, "Repos/absent"), /does not exist/],
  ["a file", (h) => join(h.home, "Repos/file"), /not a directory/, (h) => writeFileSync(join(h.home, "Repos/file"), "x")],
  ["a symlink into a root", (h) => join(h.home, "worktrees/link"), /symlink/, (h) => symlinkSync(h.repo, join(h.home, "worktrees/link"))],
  ["a symlinked parent escaping the roots", (h) => join(h.home, "worktrees/esc/.ssh"), /not inside/,
    (h) => symlinkSync(h.home, join(h.home, "worktrees/esc"))],
  ["a clean argument whose real path is not", (h) => join(h.home, "Repos/clean/r"), /characters/, (h) => {
    mkdirSync(join(h.home, "Repos/sp ace/r"), { recursive: true });
    symlinkSync(join(h.home, "Repos/sp ace"), join(h.home, "Repos/clean"));
  }],
  ["the repo's .git", (h) => join(h.repo, ".git"), /git directory/, (h) => gitDir(join(h.repo, ".git"))],
  ["inside the repo's .git", (h) => join(h.repo, ".git/hooks"), /git directory/, (h) => gitDir(join(h.repo, ".git"))],
  ["a bare repo", (h) => join(h.home, "Repos/bare"), /git directory/, (h) => gitDir(join(h.home, "Repos/bare"))],
  ["inside a git dir through a symlink", (h) => join(h.home, "Repos/into-git/hooks"), /git directory/, (h) => {
    gitDir(join(h.repo, ".git"));
    symlinkSync(join(h.repo, ".git"), join(h.home, "Repos/into-git"));
  }],
  ["a subdirectory of a work tree", (h) => join(h.repo, "src"), /work tree/, (h) => mkdirSync(join(h.repo, "src"))],
  ["a directory without .git", (h) => join(h.home, "Repos/plain"), /work tree/, (h) => mkdirSync(join(h.home, "Repos/plain"))],
  ["a worktree whose .git is a symlink", (h) => join(h.home, "worktrees/wt"), /work tree/,
    (h) => symlinkSync(join(h.repo, ".git"), join(h.home, "worktrees/wt/.git"))],
  ["a worktree whose git dir is outside the roots", (h) => join(h.home, "worktrees/wt"), /not inside/,
    (h) => writeFileSync(join(h.home, "worktrees/wt/.git"), `gitdir: ${join(h.home, ".ssh")}\n`)],
  ...[" ", "\t", "\n", '"', "'", "\\", ":", "%", ";", "$"].map((c): [string, (h: Host) => string, RegExp, (h: Host) => void] =>
    [`a path with ${JSON.stringify(c)}`, (h) => join(h.home, `Repos/a${c}b`), /characters/, (h) => {
      mkdirSync(join(h.home, `Repos/a${c}b/.git`), { recursive: true });
    }]),
];

const untranslatable: Array<[string, unknown, RegExp]> = [
  ["a bare Read", "Read", /names no path/],
  ["a bare Edit", "Edit", /names no path/],
  ["an empty Edit", "Edit()", /names no path/],
  ["an escape", "Read(a\\*b)", /escape/],
  ["a rule that is not a string", { Read: "x" }, /permissions\.deny/],
];

export const CASES: Case[] = [
  // start: the request itself
  ...[{ unit: "claude-pull" }, { env: { A: "1" } }, { properties: ["X=1"] }].map((extra): Case => ({
    name: `start: unknown field ${Object.keys(extra)[0]}`, tool: "start", args: start(extra), refuse: /Unrecognized key/i, calls: [],
  })),
  ...[[], "make", [1], ["a\0b"], Array(65).fill("x"), ["x".repeat(4097)]].map((argv, i): Case => ({
    name: `start: argv out of bounds #${i}`, tool: "start", args: start({ argv }), refuse: /argv/, calls: [],
  })),
  ...[0, 9, 6 * 3600 + 1, true, "600", 60.5].map((v): Case => ({
    name: `start: max_runtime_sec ${JSON.stringify(v)}`, tool: "start", args: start({ max_runtime_sec: v }), refuse: /max_runtime_sec/, calls: [],
  })),
  { name: "start: an unknown profile", tool: "start", args: start({ profile: "host" }), refuse: /profile/, calls: [] },
  ...["", "../x", "a/b", "x y", "-x", "a.b", "x".repeat(49), "a\nb", "ab\n", 5, null].map((s): Case => ({
    name: `start: slug ${JSON.stringify(s)}`, tool: "start", args: start({ slug: s }), refuse: /slug/, calls: [],
  })),
  { name: "start: no slug", tool: "start", args: (h) => ({ repo: h.repo, argv: ["true"] }), refuse: /slug/, calls: [] },

  // start: the repo path
  ...refusedRepos.map(([what, repo, why, setup]): Case => ({
    name: `start: repo is ${what}`, tool: "start", args: (h) => start({ repo: repo(h) })(h), refuse: why, calls: [],
    ...(setup ? { setup } : {}),
  })),

  // start: the session's sandbox policy
  { name: "start: no user settings", tool: "start", args: start(), refuse: /settings\.json is missing/, calls: [],
    setup: (h) => rmSync(join(h.configDir, "settings.json")) },
  { name: "start: user settings without a sandbox", tool: "start", args: start(), refuse: /sandbox/, calls: [],
    setup: (h) => writeJson(join(h.configDir, "settings.json"), { model: "haiku" }) },
  { name: "start: user sandbox that is not an object", tool: "start", args: start(), refuse: /sandbox/, calls: [],
    setup: (h) => writeJson(join(h.configDir, "settings.json"), { sandbox: "on" }) },
  { name: "start: user settings that are not JSON", tool: "start", args: start(), refuse: /config\/settings\.json/, calls: [],
    setup: (h) => writeJson(join(h.configDir, "settings.json"), "{not json") },
  ...untranslatable.map(([what, rule, why]): Case => ({
    name: `start: deny rule with ${what}`, tool: "start", args: start(), refuse: why, calls: [], setup: (h) => deny(h, rule),
  })),
  { name: "start: permissions.deny that is not a list", tool: "start", args: start(), refuse: /permissions\.deny/, calls: [],
    setup: (h) => userSettings(h, { permissions: { deny: "Read(x)" } }) },
  ...([["filesystem", "denyRead", "/etc"], ["filesystem", "denyWrite", [1]], ["network", "deniedDomains", "evil.test"]] as const)
    .map(([block, key, value]): Case => ({
      name: `start: sandbox ${key} that is not a list of strings`, tool: "start", args: start(), refuse: new RegExp(key), calls: [],
      setup: (h) => writeJson(join(h.configDir, "settings.json"), { sandbox: { ...SANDBOX, [block]: { ...SANDBOX[block], [key]: value } } }),
    })),
  { name: "start: managed settings that are not JSON", tool: "start", args: start(), refuse: /managed-settings\.json/, calls: [],
    setup: (h) => writeJson(join(h.managedDir, "managed-settings.json"), "{not json") },
  { name: "start: managed allowManagedDomainsOnly with user domains it does not allow", tool: "start", args: start(),
    refuse: /managed-settings\.d\/60\.json.*allowManagedDomainsOnly/s, calls: [],
    setup: (h) => writeJson(join(h.managedDir, "managed-settings.d/60.json"), { sandbox: { network: { allowManagedDomainsOnly: true, allowedDomains: ["github.com"] } } }) },
  { name: "start: managed allowManagedReadPathsOnly while the user allows reads", tool: "start", args: start(),
    refuse: /managed-settings\.json.*allowManagedReadPathsOnly/s, calls: [],
    setup: (h) => {
      writeJson(join(h.configDir, "settings.json"), { sandbox: { ...SANDBOX, filesystem: { ...SANDBOX.filesystem, allowRead: ["/srv/ur"] } } });
      writeJson(join(h.managedDir, "managed-settings.json"), { sandbox: { filesystem: { allowManagedReadPathsOnly: true, allowRead: ["/srv/ur"] } } });
    } },
  { name: "start: a managed drop-in that is not JSON", tool: "start", args: start(), refuse: /managed-settings\.d\/20\.json/, calls: [],
    setup: (h) => writeJson(join(h.managedDir, "managed-settings.d/20.json"), "{not json") },
  { name: "start: the session project's settings are not JSON", tool: "start", args: start(), refuse: /Repos\/session\/\.claude\/settings\.local\.json/,
    calls: [], setup: (h) => writeJson(join(h.project, ".claude/settings.local.json"), "{not json") },
  { name: "start: the repo's project settings are not JSON", tool: "start", args: start(), refuse: /Repos\/main\/\.claude\/settings\.local\.json/,
    calls: [], setup: (h) => writeJson(join(h.repo, ".claude/settings.local.json"), "{not json") },
  { name: "start: the repo's project sandbox is not an object", tool: "start", args: start(), refuse: /Repos\/main\/\.claude\/settings\.json/,
    calls: [], setup: (h) => writeJson(join(h.repo, ".claude/settings.json"), { sandbox: ["x"] }) },

  // start: what the srt policy and the unit get
  { name: "start: the session's network, its read denies, writes only to the repo and the job caches", tool: "start", args: start(),
    reply: /started claude-job-check\.service/, calls: ["show", "systemd-run"],
    has: (h) => ({ denyRead: SANDBOX.filesystem.denyRead, allowedDomains: SANDBOX.network.allowedDomains, denyWrite: ["~/Repos/main/release.key"] }),
    lacks: () => ({ allowWrite: SANDBOX.filesystem.allowWrite }) },
  { name: "start: Read rules are read denies as Claude Code resolves them", tool: "start", args: start(),
    setup: (h) => deny(h, "Read(//srv/secret)", "Read(~/.aws/**)", "Read(.env)", "Read(/private/x)", "Read(**/*.pem)", " Read(~) "),
    has: (h) => ({ denyRead: ["/srv/secret", `${h.home}/.aws/**`, `${h.repo}/.env`, `${h.configDir}/private/x`, `${h.repo}/private/x`,
      `${h.repo}/**/*.pem`, h.home] }),
    lacks: () => ({ denyWrite: ["/srv/secret"] }) },
  { name: "start: Edit and Write rules are write denies", tool: "start", args: start(),
    setup: (h) => deny(h, "Edit(//srv/locked)", "Write(~/.zshrc)", "Edit(build/out.txt)"),
    has: (h) => ({ denyWrite: ["/srv/locked", `${h.home}/.zshrc`, `${h.repo}/build/out.txt`] }),
    lacks: () => ({ denyRead: ["/srv/locked"] }) },
  { name: "start: other tools' rules reach no path list", tool: "start", args: start(),
    setup: (h) => deny(h, "Bash(rm *)", "Grep(//srv/g)", "mcp__x__y", "WebSearch", "WebFetch(/srv/w)"),
    lacks: () => ({ denyRead: ["/srv/g", "/srv/w"], denyWrite: ["/srv/g", "/srv/w"] }) },
  { name: "start: WebFetch domain rules are denied domains", tool: "start", args: start(),
    setup: (h) => deny(h, "WebFetch(domain:evil.example)", "WebFetch"), has: () => ({ deniedDomains: ["evil.example"] }) },
  { name: "start: the user sandbox's own denied domains stay denied", tool: "start", args: start(),
    setup: (h) => writeJson(join(h.configDir, "settings.json"), { sandbox: { ...SANDBOX, network: { ...SANDBOX.network, deniedDomains: ["bad.example"] } } }),
    has: () => ({ deniedDomains: ["bad.example"] }) },
  { name: "start: managed settings and drop-ins add their denies", tool: "start", args: start(),
    setup: (h) => {
      writeJson(join(h.managedDir, "managed-settings.json"), { permissions: { deny: ["Read(//srv/managed)"] }, sandbox: { filesystem: { denyWrite: ["/srv/mw"] } } });
      writeJson(join(h.managedDir, "managed-settings.d/10.json"), { sandbox: { network: { deniedDomains: ["drop.example"] } } });
      writeJson(join(h.managedDir, "managed-settings.d/notes.txt"), "{not json");
    },
    has: () => ({ denyRead: ["/srv/managed"], denyWrite: ["/srv/mw"], deniedDomains: ["drop.example"] }) },
  { name: "start: a managed full settings file adds its denies and none of its allows", tool: "start", args: start(),
    reply: /started claude-job-check\.service/, calls: ["show", "systemd-run"],
    setup: (h) => writeJson(join(h.managedDir, "managed-settings.d/60.json"), {
      permissions: { allow: ["Edit(//srv/ma/**)"], deny: ["Read(//srv/md)"] },
      sandbox: {
        enabled: true, autoAllowBashIfSandboxed: true,
        filesystem: { allowWrite: ["/", "/srv/mw"], allowRead: ["/srv/mr"], denyRead: ["/srv/mdr"], allowManagedReadPathsOnly: false },
        network: { allowedDomains: ["managed.example"], allowAllUnixSockets: true, allowManagedDomainsOnly: false },
      },
    }),
    has: () => ({ denyRead: ["/srv/md", "/srv/mdr"] }),
    lacks: () => ({ allowWrite: ["/", "/srv/mw"], allowRead: ["/srv/mr"], allowedDomains: ["managed.example"] }) },
  { name: "start: managed network option that narrows the user's", tool: "start", args: start(),
    refuse: /managed-settings\.d\/60\.json.*allowAllUnixSockets/s, calls: [],
    setup: (h) => writeJson(join(h.managedDir, "managed-settings.d/60.json"), { sandbox: { network: { allowAllUnixSockets: false } } }) },
  { name: "start: project network option that narrows the user's", tool: "start", args: start(),
    refuse: /settings\.local\.json.*allowAllUnixSockets/s, calls: [],
    setup: (h) => writeJson(join(h.repo, ".claude/settings.local.json"), { sandbox: { network: { allowAllUnixSockets: false } } }) },
  { name: "start: managed allowManagedDomainsOnly that allows every user domain", tool: "start", args: start(),
    reply: /started claude-job-check\.service/,
    setup: (h) => writeJson(join(h.managedDir, "managed-settings.d/60.json"), { sandbox: { network: { allowManagedDomainsOnly: true, allowedDomains: SANDBOX.network.allowedDomains } } }),
    has: () => ({ allowedDomains: SANDBOX.network.allowedDomains }) },
  { name: "start: project denies merge, project allows never widen", tool: "start", args: start(),
    setup: (h) => {
      writeJson(join(h.repo, ".claude/settings.local.json"), {
        permissions: { deny: ["Read(./reports/held/**)", "Edit(build/locked)", "Read(/abs-looking)"], allow: ["Edit(//srv/widened/**)"] },
        sandbox: { filesystem: { allowWrite: ["/srv/widened"], denyRead: ["/srv/pd", "rel-pd"] }, network: { allowedDomains: ["evil.example"] } },
      });
      writeJson(join(h.repo, ".claude/settings.json"), { permissions: { deny: ["Read(//srv/shared)"] } });
    },
    has: (h) => ({ denyRead: [`${h.repo}/reports/held/**`, "/srv/shared", "/srv/pd", `${h.repo}/rel-pd`, `${h.repo}/abs-looking`,
      `${h.repo}/.claude/abs-looking`], denyWrite: [`${h.repo}/build/locked`] }),
    lacks: () => ({ allowWrite: ["/srv/widened"], allowedDomains: ["evil.example"] }) },
  { name: "start: the session project's denies hold in a job in another repo", tool: "start", args: start(),
    setup: (h) => writeJson(join(h.project, ".claude/settings.json"), { permissions: { deny: [`Read(/${h.repo}/s.txt)`, "Edit(build/out)"] } }),
    has: (h) => ({ denyRead: [`${h.repo}/s.txt`], denyWrite: [`${h.project}/build/out`] }) },
  { name: "start: profile nix adds the heavy slice and memory-pressure file, no other bind", tool: "start", args: start({ profile: "nix" }),
    has: (h) => ({ props: [`BindReadOnlyPaths=-${h.home}/.nix-memory-pressure`, "Slice=ram-heavy.slice", "OOMPolicy=kill"] }),
    lacks: () => ({ props: ["BindPaths=/"] }) },
  { name: "start: profile repo has no heavy slice", tool: "start", args: start(),
    lacks: () => ({ props: ["Slice=ram-heavy.slice", "OOMPolicy=kill"] }) },
  { name: "start: max_runtime_sec bounds the unit", tool: "start", args: start({ max_runtime_sec: 600 }), reply: /stopped after 600s/,
    has: () => ({ props: ["TimeoutStartSec=600"] }) },
  { name: "start: the default runtime is four hours", tool: "start", args: start(), has: () => ({ props: ["TimeoutStartSec=14400"] }) },
  { name: "start: the caller's argv never reaches the properties", tool: "start",
    args: start({ argv: ["sh", "-c", "PrivateNetwork=no", "BindPaths=/"] }), lacks: () => ({ props: ["PrivateNetwork=no", "BindPaths=/"] }) },
  { name: "start: a worktree's git dirs outside it are bound read-only", tool: "start", args: (h) => start({ repo: join(h.home, "worktrees/wt") })(h),
    setup: (h) => {
      const admin = join(h.repo, ".git/worktrees/wt");
      mkdirSync(admin, { recursive: true });
      writeFileSync(join(admin, "commondir"), "../..\n");
      writeFileSync(join(h.home, "worktrees/wt/.git"), `gitdir: ${admin}\n`);
    },
    has: (h) => ({ props: [`BindPaths=${h.home}/worktrees/wt`, `BindReadOnlyPaths=${h.repo}/.git`] }),
    lacks: (h) => ({ props: [`BindReadOnlyPaths=${h.repo}/.git/worktrees/wt`] }) },
  { name: "start: a worktree's malformed .git binds nothing extra", tool: "start", args: (h) => start({ repo: join(h.home, "worktrees/wt") })(h),
    setup: (h) => writeFileSync(join(h.home, "worktrees/wt/.git"), "not a pointer\n"),
    lacks: (h) => ({ props: [`BindReadOnlyPaths=${h.repo}/.git`] }) },

  { name: "start: a git dir inside the repo is not bound again", tool: "start", args: start(),
    setup: (h) => {
      rmSync(join(h.repo, ".git"), { recursive: true });
      gitDir(join(h.repo, "real-git"));
      writeFileSync(join(h.repo, ".git"), "gitdir: real-git\n");
    },
    lacks: (h) => ({ props: [`BindReadOnlyPaths=${h.repo}/real-git`] }) },

  // start: the unit
  { name: "start: a stopped run's log and policy are replaced, fresh", tool: "start", args: start(), reply: /started/, log: /^ran \d+\n$/,
    setup: (h) => {
      writeJson(logFile(h), "previous run\n");
      writeJson(logFile(h).replace(/\.log$/, ".srt.json"), "{}");
    },
    has: (h) => ({ denyRead: SANDBOX.filesystem.denyRead }) },
  { name: "start: a loaded unit is refused, its log kept", tool: "start", args: start(), refuse: /already exists/, calls: ["show"], log: /^previous run\n$/,
    setup: (h) => {
      loaded(h);
      writeJson(logFile(h), "previous run\n");
    } },
  { name: "start: systemd-run failing is a failed start", tool: "start", args: start(), refuse: /could not start.*Failed to start/s,
    calls: ["show", "systemd-run"], setup: (h) => writeFileSync(join(h.bin, "run.rc"), "1") },
  { name: "start: a slow systemd-run that left no unit is not started", tool: "start", args: start(), refuse: /not started/,
    calls: ["show", "systemd-run", "show"], setup: (h) => {
      writeFileSync(join(h.bin, "run.sleep"), "5");
      writeFileSync(join(h.bin, "run.noload"), "");
    } },
  { name: "start: a slow systemd-run that left the unit is reported as started", tool: "start", args: start(),
    reply: /started claude-job-check\.service.*timed out.*activating\/start/s, calls: ["show", "systemd-run", "show"],
    setup: (h) => writeFileSync(join(h.bin, "run.sleep"), "5") },

  // status, log, stop
  ...(["status", "log", "stop"] as const).flatMap((tool) => [{ slug: "pull", unit: "claude-pull" }, { unit: "claude-pull" }, { slug: "claude-pull.service" }]
    .map((args): Case => ({ name: `${tool}: refuses ${JSON.stringify(args)}`, tool, args: () => args, refuse: /slug|Unrecognized key/i, calls: [] }))),
  { name: "status: a unit that is not loaded", tool: "status", args: slug("pull"), reply: /no job claude-job-pull\.service is loaded/, calls: ["show"] },
  { name: "status: an exited oneshot is settled", tool: "status", args: slug("pull"), setup: (h) => loaded(h),
    reply: /^unit claude-job-pull\.service active\/exited result=success status=0 .*\nsettled; log: .*claude-job-pull\.log$/s, calls: ["show"] },
  { name: "status: a failed unit is settled", tool: "status", args: slug("pull"), setup: (h) => loaded(h, "failed", "failed"), reply: /\nsettled;/ },
  { name: "status: an inactive unit that exited is settled", tool: "status", args: slug("pull"), setup: (h) => loaded(h, "inactive", "dead"), reply: /\nsettled;/ },
  { name: "status: a queued unit (inactive, no exit yet) is running", tool: "status", args: slug("pull"),
    setup: (h) => loaded(h, "inactive", "dead", ""), reply: /\nrunning;/ },
  { name: "status: an activating unit is running", tool: "status", args: slug("pull"), setup: (h) => loaded(h, "activating", "start", ""), reply: /\nrunning;/ },
  { name: "status: wait_sec past the limit", tool: "status", args: () => ({ slug: "pull", wait_sec: 541 }), refuse: /wait_sec/, calls: [] },
  { name: "log: no log yet", tool: "log", args: slug("check"), reply: /^no log at .*claude-job-check\.log$/, calls: [] },
  { name: "log: the tail is bounded by lines", tool: "log", args: () => ({ slug: "check", lines: 3 }),
    setup: (h) => writeJson(logFile(h), Array.from({ length: 1000 }, (_, i) => `line ${i}\n`).join("")),
    reply: /, last 3 lines:\nline 997\nline 998\nline 999$/, calls: [] },
  { name: "log: more lines than the limit", tool: "log", args: () => ({ slug: "check", lines: 501 }), refuse: /lines/, calls: [] },
  { name: "log: a symlinked log is not followed", tool: "log", args: slug("check"), refuse: /ELOOP|symbolic link/i, calls: [],
    setup: (h) => {
      writeJson(join(h.home, "secret"), "SECRET\n");
      mkdirSync(dirname(logFile(h)), { recursive: true });
      symlinkSync(join(h.home, "secret"), logFile(h));
    } },
  { name: "stop: a unit that is not loaded", tool: "stop", args: slug("pull"), refuse: /no job/, calls: ["show"] },
  { name: "stop: stops and unloads a loaded unit", tool: "stop", args: slug("pull"), setup: (h) => loaded(h),
    reply: /stopped and unloaded claude-job-pull\.service \(was active\/exited result=success\)/, calls: ["show", "stop", "reset-failed"] },
  { name: "stop: a failed stop is reported", tool: "stop", args: slug("pull"), refuse: /could not stop.*Failed to stop/s, calls: ["show", "stop"],
    setup: (h) => {
      loaded(h);
      writeFileSync(join(h.bin, "stop.rc"), "1");
    } },
];
