// node --test tests/ts/smarthome-ssh.test.mts
//
// The host-pinned smarthome SSH broker: policy loading, request validation, the
// ssh argv it builds, output redaction, and the tool end to end against a fake
// ssh executable that records the argv and environment it was started with.
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import assert from "node:assert/strict";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  buildSshArgv, composeOutput, createServer, DEFAULT_TIMEOUT_MS, loadPolicy, MAX_COMMAND_CHARS, parsePolicy,
  pathWithin, runArgv, runtimeDir, sshEnv, validateRequest, type Policy, type RunArgv,
} from "../../runtime/mcps/smarthome-ssh/server.mts";

/** Enough PATH for the fake ssh's sh builtins and coreutils. */
const ENV = { PATH: process.env["PATH"] ?? "/usr/bin:/bin" };
const SERVER_DIR = new URL("../../runtime/mcps/smarthome-ssh/", import.meta.url).pathname;
const SERVER = join(SERVER_DIR, "server.mts");
const REPO = new URL("../../", import.meta.url).pathname;

type Fx = { root: string; knownHosts: string; ssh: string; agentRoot: string; agent: string };
let fx: Fx;

beforeEach(() => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "smarthome-ssh-")));
  const knownHosts = join(root, "known_hosts");
  writeFileSync(knownHosts, "home-server,192.0.2.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA root@home-server\n");
  const ssh = join(root, "ssh");
  writeFileSync(ssh, "#!/bin/sh\n");
  chmodSync(ssh, 0o755);
  const agentRoot = join(root, "run");
  mkdirSync(agentRoot);
  const agent = join(agentRoot, "agent.sock");
  writeFileSync(agent, "");
  fx = { root, knownHosts, ssh, agentRoot, agent };
});
afterEach(() => rmSync(fx.root, { recursive: true, force: true }));

function rawPolicy(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    host: "home-server",
    user: "jonathan",
    knownHostsFile: fx.knownHosts,
    sshExecutable: fx.ssh,
    identityAgent: fx.agent,
    identityAgentRoot: fx.agentRoot,
    connectTimeoutSec: 10,
    maxTimeoutMs: 600000,
    outputLimitChars: 60000,
    ...overrides,
  };
}

const policy = (overrides: Record<string, unknown> = {}): Policy => loadPolicy({ smarthomeSsh: rawPolicy(overrides) });

/** The redaction marker, built here so this file never holds one literally. */
const marker = (label: string, chars: number): string => ["[REDACTED", label, `${chars}chars]`].join(":");

/** A fake ssh that records its argv (one per line) and environment, then runs `body`. */
function fakeSsh(body: string): { ssh: string; argvFile: string; envFile: string } {
  const argvFile = join(fx.root, "argv.txt");
  const envFile = join(fx.root, "env.txt");
  writeFileSync(fx.ssh, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > '${argvFile}'\nenv > '${envFile}'\n${body}\n`);
  chmodSync(fx.ssh, 0o755);
  return { ssh: fx.ssh, argvFile, envFile };
}

function writeConfig(overrides: Record<string, unknown> = {}): string {
  const path = join(fx.root, "config.json");
  writeFileSync(path, JSON.stringify({ smarthomeSsh: rawPolicy(overrides) }));
  return path;
}

async function connect(configPath: string, run?: RunArgv): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(run === undefined ? { configPath } : { configPath, run }).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

function text(res: { content?: unknown }): string {
  const content = res.content as { type: string; text: string }[];
  assert.equal(content.length, 1);
  assert.equal(content[0]?.type, "text");
  return content[0]?.text ?? "";
}

// --- tool surface ---------------------------------------------------------

test("exposes only the ssh tool, with the old description and a closed schema", async () => {
  const client = await connect(writeConfig());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ["ssh"]);
  const tool = tools[0]!;
  assert.equal(
    tool.description,
    "Runs one command on the smarthome home-server over SSH as the pinned "
      + "administrator account. The host key is pinned and authentication uses "
      + "the existing SSH agent; forwarding and proxies are disabled. The command "
      + "is interpreted by the remote login shell. Returns stdout, stderr, and the "
      + "exit code. On timeout the local client stops but the remote command may "
      + "keep running; use systemd-run or nohup remotely for long jobs.",
  );
  const schema = tool.inputSchema as Record<string, unknown>;
  assert.equal(schema["additionalProperties"], false);
  assert.deepEqual(schema["required"], ["command"]);
  const props = schema["properties"] as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(props).sort(), ["command", "timeout"]);
  assert.equal(props["command"]?.["type"], "string");
  assert.equal(props["command"]?.["description"], "Command line to run on home-server.");
  assert.equal(props["timeout"]?.["type"], "integer");
  assert.equal(props["timeout"]?.["description"], `Timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}).`);
});

test("schema rejects an extra field, a non-string command and a string timeout before ssh runs", async () => {
  let called = false;
  const client = await connect(writeConfig(), async () => ((called = true), { rc: 0, stdout: "", stderr: "" }));
  for (const args of [{ command: "true", host: "x" }, { command: 3 }, { command: "true", timeout: "10" }, { command: "true", timeout: true }, {}]) {
    const res = await client.callTool({ name: "ssh", arguments: args });
    assert.equal(res.isError, true, JSON.stringify(args));
  }
  assert.equal(called, false);
});

// --- policy ---------------------------------------------------------------

test("a valid policy loads", () => {
  const p = policy();
  assert.equal(p.host, "home-server");
  assert.equal(p.user, "jonathan");
  assert.equal(p.knownHostsFile, fx.knownHosts);
  assert.equal(p.identityAgent, fx.agent);
});

test("the policy must sit under smarthomeSsh", () => {
  for (const config of [{}, { smarthomeSsh: [] }, [], null, "x"]) {
    assert.throws(() => loadPolicy(config), { message: "policy must contain a smarthomeSsh object" });
  }
});

test("missing and unknown keys fail closed, naming the keys", () => {
  const raw = rawPolicy();
  delete raw["host"];
  delete raw["user"];
  assert.throws(() => loadPolicy({ smarthomeSsh: raw }), { message: "policy is missing keys: host, user" });
  assert.throws(() => policy({ extra: true, another: 1 }), { message: "policy has unknown keys: another, extra" });
});

test("only policy version 1 is accepted", () => {
  for (const version of [2, 0, "1", null]) {
    assert.throws(() => policy({ version }), { message: "unsupported policy version" });
  }
});

test("host and user must be plain names", () => {
  for (const bad of ["-oProxyCommand=x", "home server", "a@b", "", "home-server\n", ".x", "a".repeat(64), 7]) {
    assert.throws(() => policy({ host: bad }), { message: "policy host must be a plain name" }, JSON.stringify(bad));
    assert.throws(() => policy({ user: bad }), { message: "policy user must be a plain name" }, JSON.stringify(bad));
  }
  assert.equal(policy({ user: "a".repeat(63) }).user, "a".repeat(63));
});

test("timeouts and the output limit must be positive integers", () => {
  for (const key of ["connectTimeoutSec", "maxTimeoutMs", "outputLimitChars"]) {
    for (const bad of [0, -1, 1.5, true, "10", null]) {
      assert.throws(() => policy({ [key]: bad }), { message: `policy ${key} must be a positive integer` }, `${key}=${JSON.stringify(bad)}`);
    }
  }
});

test("sshExecutable must be an absolute path to an executable file", () => {
  assert.throws(() => policy({ sshExecutable: "ssh" }), { message: "policy sshExecutable must be an absolute path" });
  assert.throws(() => policy({ sshExecutable: 5 }), { message: "policy sshExecutable must be an absolute path" });
  chmodSync(fx.ssh, 0o644);
  assert.throws(() => policy(), { message: `BROKEN safety boundary: sshExecutable is not executable: ${fx.ssh}` });
  assert.throws(() => policy({ sshExecutable: fx.agentRoot }), { message: `BROKEN safety boundary: sshExecutable is not executable: ${fx.agentRoot}` });
});

test("path keys must be non-empty, and the agent paths absolute", () => {
  for (const key of ["knownHostsFile", "identityAgent", "identityAgentRoot"]) {
    assert.throws(() => policy({ [key]: "" }), { message: `policy ${key} must be a non-empty path` });
    assert.throws(() => policy({ [key]: 3 }), { message: `policy ${key} must be a non-empty path` });
  }
  assert.throws(() => policy({ identityAgent: "agent.sock" }), { message: "policy identityAgent must be an absolute path" });
  assert.throws(() => policy({ identityAgentRoot: "run" }), { message: "policy identityAgentRoot must be an absolute path" });
});

test("known_hosts must pin the configured host", () => {
  writeFileSync(fx.knownHosts, "other ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA root@other\n");
  assert.throws(() => policy(), { message: "known_hosts does not pin host 'home-server'" });
  // A comment, or a line without a key, pins nothing.
  writeFileSync(fx.knownHosts, "  #old,home-server ssh-ed25519 AAAA\nhome-server ssh-ed25519\n");
  assert.throws(() => policy(), /known_hosts does not pin host/);
  writeFileSync(fx.knownHosts, "# header\r\n192.0.2.10,home-server\tssh-ed25519 AAAA\r\n");
  assert.equal(policy().host, "home-server");
});

test("a missing known_hosts fails closed, naming the local file", () => {
  unlinkSync(fx.knownHosts);
  assert.throws(() => policy(), (err: Error) => {
    assert.match(err.message, /known_hosts is missing/);
    assert.ok(err.message.includes(fx.knownHosts));
    return true;
  });
});

test("an unreadable known_hosts fails closed", () => {
  assert.throws(() => policy({ knownHostsFile: fx.agentRoot }), { message: `BROKEN safety boundary: known_hosts is unreadable: ${fx.agentRoot}` });
  writeFileSync(fx.knownHosts, Buffer.from([0x68, 0xff, 0xfe, 0x0a]));
  assert.throws(() => policy(), { message: `BROKEN safety boundary: known_hosts is unreadable: ${fx.knownHosts}` });
});

test("a relative known_hosts resolves next to the server", () => {
  const p = loadPolicy({ smarthomeSsh: rawPolicy({ knownHostsFile: "known_hosts" }) }, { baseDir: fx.root });
  assert.equal(p.knownHostsFile, fx.knownHosts);
});

test("the agent socket must stay under the agent root", () => {
  const outside = join(fx.root, "elsewhere.sock");
  writeFileSync(outside, "");
  assert.throws(() => policy({ identityAgent: outside }), { message: "BROKEN safety boundary: identity agent is outside its allowed root" });
  assert.throws(() => policy({ identityAgent: join(fx.agentRoot, "..", "elsewhere.sock") }), /identity agent is outside its allowed root/);
  assert.throws(() => policy({ identityAgent: `${fx.agentRoot}-x/agent.sock` }), /identity agent is outside its allowed root/);
});

test("a symlink under the agent root that leads outside it is refused", () => {
  const outside = join(fx.root, "elsewhere.sock");
  writeFileSync(outside, "");
  const link = join(fx.agentRoot, "link.sock");
  symlinkSync(outside, link);
  assert.throws(() => policy({ identityAgent: link }), /identity agent is outside its allowed root/);
});

test("a missing agent socket fails closed when the policy loads", () => {
  unlinkSync(fx.agent);
  assert.throws(() => policy(), { message: `BROKEN safety boundary: identity agent socket is unavailable: ${fx.agent}` });
});

test("agent paths expand the %t runtime-dir token", () => {
  const p = loadPolicy(
    { smarthomeSsh: rawPolicy({ identityAgent: "%t/agent.sock", identityAgentRoot: "%t" }) },
    { runtimeDir: fx.agentRoot },
  );
  assert.equal(p.identityAgent, fx.agent);
  assert.equal(p.identityAgentRoot, fx.agentRoot);
  // Only a whole leading component is the token.
  assert.throws(
    () => loadPolicy({ smarthomeSsh: rawPolicy({ identityAgent: "%tx/agent.sock" }) }, { runtimeDir: fx.agentRoot }),
    { message: "policy identityAgent must be an absolute path" },
  );
});

test("the runtime dir is derived from the uid", () => {
  assert.equal(runtimeDir(), `/run/user/${process.getuid?.()}`);
});

test("pathWithin compares whole components", () => {
  assert.equal(pathWithin("/run/user/1", "/run/user/1"), true);
  assert.equal(pathWithin("/run/user/1/gcr/ssh", "/run/user/1"), true);
  assert.equal(pathWithin("/run/user/10/gcr/ssh", "/run/user/1"), false);
  assert.equal(pathWithin("/x", "/"), true);
});

// --- request --------------------------------------------------------------

test("command is required, non-blank, NUL-free and bounded", () => {
  const p = policy();
  for (const bad of [{}, { command: "" }, { command: "   " }, { command: "\t\n" }, { command: 3 }, { command: "a\x00b" }, { command: "x".repeat(20000) }]) {
    assert.throws(() => validateRequest(bad, p), Error, JSON.stringify(bad).slice(0, 40));
  }
  assert.throws(() => validateRequest({ command: "a\x00b" }, p), { message: "command must not contain NUL" });
  assert.throws(() => validateRequest({ command: " " }, p), { message: "command must be a non-empty string" });
  assert.throws(() => validateRequest({ command: "x".repeat(MAX_COMMAND_CHARS + 1) }, p), { message: "command exceeds 16384 characters" });
  assert.equal(validateRequest({ command: "x".repeat(MAX_COMMAND_CHARS) }, p).command.length, MAX_COMMAND_CHARS);
  // Characters, not UTF-16 units: an astral character counts once.
  assert.equal(validateRequest({ command: "\u{1F600}".repeat(MAX_COMMAND_CHARS) }, p).command.length, 2 * MAX_COMMAND_CHARS);
});

test("unknown fields are rejected", () => {
  assert.throws(() => validateRequest({ command: "true", host: "x", a: 1 }, policy()), { message: "unexpected fields: a, host" });
  assert.throws(() => validateRequest([], policy()), { message: "arguments must be an object" });
});

test("timeout defaults and bounds", () => {
  const p = policy();
  assert.equal(validateRequest({ command: "true" }, p).timeout, DEFAULT_TIMEOUT_MS);
  assert.equal(validateRequest({ command: "true", timeout: 600000 }, p).timeout, 600000);
  for (const bad of [0, -1, 600001]) {
    assert.throws(() => validateRequest({ command: "true", timeout: bad }, p), { message: "timeout must be between 1 and 600000 ms" });
  }
  for (const bad of [true, "10", 1.5]) {
    assert.throws(() => validateRequest({ command: "true", timeout: bad }, p), { message: "timeout must be an integer number of milliseconds" });
  }
});

// --- argv -----------------------------------------------------------------

test("the argv pins target, hardening options and puts the command last", () => {
  assert.deepEqual(buildSshArgv("systemctl --failed", policy()), [
    fx.ssh, "-F", "/dev/null", "-T",
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${fx.knownHosts}`,
    "-o", "GlobalKnownHostsFile=/dev/null",
    "-o", "UpdateHostKeys=no",
    "-o", `IdentityAgent=${fx.agent}`,
    "-o", "IdentityFile=none",
    "-o", "ForwardAgent=no",
    "-o", "ForwardX11=no",
    "-o", "ClearAllForwardings=yes",
    "-o", "PermitLocalCommand=no",
    "-o", "ProxyCommand=none",
    "-o", "ProxyJump=none",
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "LogLevel=ERROR",
    "--", "jonathan@home-server", "systemctl --failed",
  ]);
});

test("command text cannot become ssh options", () => {
  const argv = buildSshArgv("-oProxyCommand=evil", policy());
  assert.equal(argv.at(-1), "-oProxyCommand=evil");
  assert.ok(argv.indexOf("--") < argv.indexOf("-oProxyCommand=evil"));
});

test("the ssh environment is minimal", () => {
  const env = sshEnv(policy());
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "LANG", "PATH"]);
  assert.equal(env["PATH"], "/run/current-system/sw/bin:/usr/bin:/bin");
  assert.equal(env["LANG"], "C.UTF-8");
});

test("a missing agent socket fails closed when the argv is built", () => {
  const p = policy();
  unlinkSync(fx.agent);
  assert.throws(() => buildSshArgv("true", p), /identity agent socket is unavailable/);
});

// --- output ---------------------------------------------------------------

test("output is composed as stdout, stderr and the exit code", () => {
  assert.equal(composeOutput(0, "out\n\n", "", 100), "out\n--- exit 0 ---");
  assert.equal(composeOutput(2, "", "bad\n", 100), "--- stderr ---\nbad\n--- exit 2 ---");
  assert.equal(composeOutput(1, "a", "b", 100), "a\n--- stderr ---\nb\n--- exit 1 ---");
});

test("output is capped with a truncation marker, counting characters", () => {
  assert.equal(composeOutput(0, "x".repeat(500), "", 100), `${"x".repeat(100)}\n[smarthome-ssh] output truncated`);
  assert.equal(composeOutput(0, "\u{1F600}".repeat(20), "", 10), `${"\u{1F600}".repeat(10)}\n[smarthome-ssh] output truncated`);
  assert.equal(composeOutput(0, "abc", "", 18), "abc\n--- exit 0 ---");
});

test("secrets are redacted before output reaches the model", () => {
  const armor = (word: string, kind: string): string => `-----${word} ${kind} PRIVATE KEY-----`;
  const key = `${armor("BEGIN", "OPENSSH")}\nabc\n${armor("END", "OPENSSH")}`;
  const body = composeOutput(0, `before\n${key}\nafter`, "", 60000);
  assert.equal(body, `before\n${marker("private-key", key.length)}\nafter\n--- exit 0 ---`);
  // An unterminated key is redacted to the end.
  const open = `${armor("BEGIN", "RSA")}\nabc`;
  assert.equal(composeOutput(0, open, "", 60000), marker("private-key", `${open}\n--- exit 0 ---`.length));
  const ant = `sk-ant-api03-${"A".repeat(30)}`;
  const ghp = `ghp_${"a".repeat(36)}`;
  const aws = `AKIA${"B".repeat(16)}`;
  const out = composeOutput(0, `${ant} ${ghp} ${aws}`, "", 60000);
  assert.equal(out, `${marker("anthropic-api", ant.length)} ${marker("github-token", 40)} ${marker("aws-access", 20)}\n--- exit 0 ---`);
  // Word boundaries are Unicode-aware, as in Python: a token glued to a letter is not a token.
  assert.equal(composeOutput(0, `é${ghp}`, "", 60000), `é${ghp}\n--- exit 0 ---`);
});

// --- running ssh ------------------------------------------------------------

test("runArgv runs the argv without a shell and returns its output and exit code", async () => {
  const { ssh, argvFile } = fakeSsh("echo out; echo err >&2; exit 3");
  const res = await runArgv([ssh, "$(touch canary)", "a b"], ENV, 5000);
  assert.deepEqual(res, { rc: 3, stdout: "out\n", stderr: "err\n" });
  assert.equal(readFileSync(argvFile, "utf8"), "$(touch canary)\na b\n");
  assert.equal(existsSync(join(fx.root, "canary")), false);
});

test("runArgv gives the child /dev/null on stdin and translates newlines", async () => {
  const { ssh } = fakeSsh("cat; printf 'a\\r\\nb\\rc'");
  const res = await runArgv([ssh], ENV, 5000);
  assert.deepEqual(res, { rc: 0, stdout: "a\nb\nc", stderr: "" });
});

test("runArgv stops a command that exceeds its timeout and says so", async () => {
  const { ssh } = fakeSsh("echo started; exec sleep 30");
  const started = Date.now();
  const res = await runArgv([ssh], ENV, 300);
  assert.ok(Date.now() - started < 4000, "the local client must be stopped");
  assert.equal(res.rc, 124);
  assert.equal(res.stdout, "started\n");
  assert.equal(
    res.stderr,
    "[smarthome-ssh] command exceeded timeout of 300 ms; the local ssh client was stopped, but the remote command may still be running.",
  );
});

test("runArgv signals the whole process group on timeout", async () => {
  const pidFile = join(fx.root, "grandchild.pid");
  const { ssh } = fakeSsh(`sleep 30 & echo $! > '${pidFile}'; wait`);
  await runArgv([ssh], ENV, 300);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  await sleep(100);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("a cancelled call terminates the ssh process group", async () => {
  const { ssh } = fakeSsh("exec sleep 30");
  const ac = new AbortController();
  const started = Date.now();
  const pending = runArgv([ssh], ENV, 30000, ac.signal);
  await sleep(200);
  ac.abort();
  const res = await pending;
  assert.ok(Date.now() - started < 4000);
  assert.equal(res.rc, -15);
});

// --- the tool end to end ----------------------------------------------------

test("the ssh tool runs the built argv with the minimal env and returns composed output", async () => {
  const { argvFile, envFile } = fakeSsh("echo home-server");
  const client = await connect(writeConfig());
  const res = await client.callTool({ name: "ssh", arguments: { command: "hostname", timeout: 5000 } });
  assert.equal(res.isError, undefined);
  assert.equal(text(res), "home-server\n--- exit 0 ---");
  const argv = readFileSync(argvFile, "utf8").trimEnd().split("\n");
  assert.deepEqual(argv.slice(-3), ["--", "jonathan@home-server", "hostname"]);
  const env = readFileSync(envFile, "utf8");
  assert.doesNotMatch(env, /SSH_AUTH_SOCK/);
  assert.match(env, /^LANG=C\.UTF-8$/m);
});

test("the tool passes the requested timeout to the runner", async () => {
  const calls: { argv: readonly string[]; env: Record<string, string>; timeoutMs: number }[] = [];
  const client = await connect(writeConfig(), async (argv, env, timeoutMs) => {
    calls.push({ argv, env, timeoutMs });
    return { rc: 0, stdout: "home-server\n", stderr: "" };
  });
  await client.callTool({ name: "ssh", arguments: { command: "hostname", timeout: 5000 } });
  await client.callTool({ name: "ssh", arguments: { command: "hostname" } });
  assert.deepEqual(calls.map((c) => c.timeoutMs), [5000, DEFAULT_TIMEOUT_MS]);
  assert.equal(calls[0]?.argv.at(-1), "hostname");
  assert.equal("SSH_AUTH_SOCK" in (calls[0]?.env ?? {}), false);
});

test("a refused request comes back as a tool error and never runs ssh", async () => {
  let called = false;
  const run: RunArgv = async () => ((called = true), { rc: 0, stdout: "", stderr: "" });
  const client = await connect(writeConfig(), run);
  const res = await client.callTool({ name: "ssh", arguments: { command: "true", timeout: 600001 } });
  assert.equal(res.isError, true);
  assert.equal(text(res), "ERROR: timeout must be between 1 and 600000 ms");
  const blank = await client.callTool({ name: "ssh", arguments: { command: "  " } });
  assert.equal(text(blank), "ERROR: command must be a non-empty string");
  assert.equal(called, false);
});

test("a broken policy comes back as a tool error and never runs ssh", async () => {
  let called = false;
  const run: RunArgv = async () => ((called = true), { rc: 0, stdout: "", stderr: "" });
  const missing = await connect(join(fx.root, "absent.json"), run);
  const res = await missing.callTool({ name: "ssh", arguments: { command: "true" } });
  assert.equal(res.isError, true);
  assert.match(text(res), /^ERROR: BROKEN safety boundary: broker config is unreadable: /);
  const unpinned = await connect(writeConfig({ host: "other-host" }), run);
  const res2 = await unpinned.callTool({ name: "ssh", arguments: { command: "true" } });
  assert.equal(text(res2), "ERROR: known_hosts does not pin host 'other-host'");
  assert.equal(called, false);
});

test("the policy is re-read on every call", async () => {
  fakeSsh("echo ok");
  const config = writeConfig();
  const client = await connect(config);
  assert.equal((await client.callTool({ name: "ssh", arguments: { command: "true" } })).isError, undefined);
  writeFileSync(config, JSON.stringify({ smarthomeSsh: rawPolicy({ user: "bad user" }) }));
  const res = await client.callTool({ name: "ssh", arguments: { command: "true" } });
  assert.equal(text(res), "ERROR: policy user must be a plain name");
});

// --- shipped config, stdio, packaging ---------------------------------------

test("the shipped config is valid and pins the host outside the repo", () => {
  const data: unknown = JSON.parse(readFileSync(join(SERVER_DIR, "config.json"), "utf8"));
  const p = parsePolicy(data, { baseDir: SERVER_DIR });
  assert.equal(p.host, "home-server");
  assert.equal(p.user, "jonathan");
  assert.equal(p.identityAgentRoot, runtimeDir());
  assert.equal(pathWithin(p.knownHostsFile, realpathSync(REPO)), false, p.knownHostsFile);
});

test("serves ssh over stdio to an SDK client", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER] });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  try {
    assert.deepEqual(client.getServerVersion(), { name: "smarthome-ssh", version: "1.0.0" });
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ["ssh"]);
  } finally {
    await client.close();
  }
});

test("the server's dependency pins equal the root versions these tests resolve", () => {
  const read = (rel: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
  const root = (read("../../package.json")["devDependencies"] ?? {}) as Record<string, string>;
  const pkg = read("../../runtime/mcps/smarthome-ssh/package.json");
  const server = (pkg["dependencies"] ?? {}) as Record<string, string>;
  assert.deepEqual(Object.fromEntries(Object.keys(server).map((k) => [k, root[k]])), server);
  assert.equal(pkg["name"], "smarthome-ssh-mcp");
});
