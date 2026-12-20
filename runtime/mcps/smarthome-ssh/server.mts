// smarthome-ssh: runs one command on exactly one configured host as exactly
// one configured user. The host key is checked against a pinned known_hosts
// file, authentication goes only through the user's SSH agent socket (no key
// file is ever opened), and every forwarding, proxy and multiplexing channel
// is off. config.json is read on every call, so a broken boundary (missing
// pin, agent socket gone) refuses the call instead of degrading it.
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

import { loadConfig } from "../lib/config.mts";
import { commandResult } from "../lib/output.mts";
import { isInside, resolveNearest } from "../lib/paths.mts";
import { run } from "../lib/run.mts";
import { serve } from "../lib/serve.mts";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_COMMAND_CHARS = 16_384;
const TAG = "[smarthome-ssh]";

/** Where the policy lives, what `%t` expands to, and the HOME ssh runs with. */
export interface Deps {
  config: string;
  runtimeDir: string;
  home: string;
}

export function defaults(): Deps {
  // The runtime dir from the uid, never the environment, so the policy stays non-injectable.
  const me = userInfo();
  return { config: fileURLToPath(new URL("./config.json", import.meta.url)), runtimeDir: `/run/user/${me.uid}`, home: me.homedir };
}

// A host or user that cannot be read as an ssh option or a user@host split.
const plainName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/, "must be a plain name");

export function policyFile(runtimeDir: string) {
  // systemd's runtime-dir specifier, as a leading path component only.
  const agentPath = z.string()
    .transform((p) => (p === "%t" || p.startsWith("%t/") ? runtimeDir + p.slice(2) : p))
    .refine(isAbsolute, "must be an absolute path");
  return z.object({
    smarthomeSsh: z.strictObject({
      version: z.literal(1),
      host: plainName,
      user: plainName,
      knownHostsFile: z.string().min(1, "must be a non-empty path"),
      sshExecutable: z.string().refine(isAbsolute, "must be an absolute path"),
      identityAgent: agentPath,
      identityAgentRoot: agentPath,
      connectTimeoutSec: z.int().positive(),
      maxTimeoutMs: z.int().positive(),
      outputLimitChars: z.int().positive(),
    }),
  });
}
type Policy = z.output<ReturnType<typeof policyFile>>["smarthomeSsh"];

const broken = (what: string): Error => new Error(`BROKEN safety boundary: ${what}`);

function pinsHost(knownHosts: string, host: string): boolean {
  let text: string;
  try {
    text = readFileSync(knownHosts, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw broken(`known_hosts is missing: ${knownHosts} (machine-local, untracked; it must pin the host key of the configured host)`);
    }
    throw broken(`known_hosts is unreadable: ${knownHosts}`);
  }
  return text.split("\n").some((line) => {
    const [names = "", ...rest] = line.trim().split(/\s+/);
    return rest.length >= 2 && !names.startsWith("#") && names.split(",").includes(host);
  });
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function loadPolicy(deps: Deps): Policy {
  const p = loadConfig(policyFile(deps.runtimeDir), deps.config).smarthomeSsh;
  const knownHostsFile = resolveNearest(resolve(dirname(deps.config), p.knownHostsFile));
  const identityAgent = resolveNearest(p.identityAgent);
  const agentRoot = resolveNearest(p.identityAgentRoot);
  if (!isExecutableFile(p.sshExecutable)) throw broken(`sshExecutable is not an executable file: ${p.sshExecutable}`);
  if (!pinsHost(knownHostsFile, p.host)) throw new Error(`known_hosts does not pin host ${p.host}: ${knownHostsFile}`);
  if (identityAgent !== agentRoot && !isInside(agentRoot, identityAgent)) throw broken("identity agent is outside its allowed root");
  if (!existsSync(identityAgent)) throw broken(`identity agent socket is unavailable: ${identityAgent}`);
  return { ...p, knownHostsFile, identityAgent };
}

function sshArgs(p: Policy, command: string): string[] {
  const options = [
    "BatchMode=yes",
    "StrictHostKeyChecking=yes",
    `UserKnownHostsFile=${p.knownHostsFile}`,
    "GlobalKnownHostsFile=/dev/null",
    "UpdateHostKeys=no",
    `IdentityAgent=${p.identityAgent}`,
    "IdentityFile=none",
    "ForwardAgent=no",
    "ForwardX11=no",
    "ClearAllForwardings=yes",
    "PermitLocalCommand=no",
    "ProxyCommand=none",
    "ProxyJump=none",
    "ControlMaster=no",
    "ControlPath=none",
    `ConnectTimeout=${p.connectTimeoutSec}`,
    "ServerAliveInterval=15",
    "ServerAliveCountMax=3",
    "LogLevel=ERROR",
  ];
  return ["-F", "/dev/null", "-T", ...options.flatMap((o) => ["-o", o]), "--", `${p.user}@${p.host}`, command];
}

const SshArgs = z.strictObject({
  command: z.string()
    .refine((s) => s.trim() !== "", "command must be a non-empty string")
    .refine((s) => !s.includes("\0"), "command must not contain NUL")
    .max(MAX_COMMAND_CHARS, `command exceeds ${MAX_COMMAND_CHARS} characters`)
    .describe("Command line to run on home-server."),
  timeout: z.int().positive().default(DEFAULT_TIMEOUT_MS)
    .describe(`Timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}).`),
});

async function ssh(deps: Deps, { command, timeout }: z.output<typeof SshArgs>, signal: AbortSignal) {
  const policy = loadPolicy(deps);
  if (timeout > policy.maxTimeoutMs) throw new Error(`timeout must be between 1 and ${policy.maxTimeoutMs} ms`);
  const r = await run(policy.sshExecutable, sshArgs(policy, command), {
    env: { PATH: "/run/current-system/sw/bin:/usr/bin:/bin", HOME: deps.home, LANG: "C.UTF-8" },
    timeoutMs: timeout,
    signal,
  });
  const note = `${TAG} command exceeded its timeout of ${timeout} ms; the local ssh client was stopped, but the remote command may still be running.`;
  const stderr = r.timedOut ? [r.stderr.trimEnd(), note].filter(Boolean).join("\n") : r.stderr;
  return commandResult({ ...r, stderr }, { limit: policy.outputLimitChars, tag: TAG });
}

export function createServer(deps: Deps = defaults()): McpServer {
  const server = new McpServer({ name: "smarthome-ssh", version: "2.0.0" });
  server.registerTool(
    "ssh",
    {
      description:
        "Runs one command on the smarthome home-server over SSH as the pinned administrator account. " +
        "The host key is pinned and authentication uses the existing SSH agent; forwarding and proxies are disabled. " +
        "The command is interpreted by the remote login shell. Returns stdout, stderr, and the exit code. " +
        "On timeout the local client stops but the remote command may keep running; use systemd-run or nohup remotely for long jobs.",
      inputSchema: SshArgs,
    },
    (args, ctx) => ssh(deps, args, ctx.mcpReq.signal),
  );
  return server;
}

if (import.meta.main) serve(() => createServer());
