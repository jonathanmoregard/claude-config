// The hardened user unit a campaign's harness runs in, and the supervisor that ties it to the broker.
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { execa } from "execa";

import { VERIFY_BINDS, verifyBindsArgs } from "../lib/paths.mts";
import { run } from "../lib/run.mts";
import { type Host, managerEnv, runEnv, TAG } from "./policy.mts";

export const UNIT_PREFIX = "claude-agent-e2e-";

// The harness runs in a hardened user unit, because scenario setup.sh and
// check.sh come from a pushed branch and run as the owner. What stays reachable
// is what a campaign needs: its output dir, the Claude login, the harness
// checkout, scenarios, mirror and readOnlyPaths (targets of its skill
// symlinks) read-only, and the network. bwrap, which the harness puts the
// agent under, must still mount a fresh /proc; ProtectKernelTunables=,
// ProtectKernelLogs= and ProtectHostname= overmount /proc and make the kernel
// refuse that (measured), so they are left out. Under PrivatePIDs= the harness
// is PID 1 and ignores SIGTERM, hence KillSignal=SIGKILL.
export const HARDENING = [
  "ProtectSystem=strict", "ProtectHome=tmpfs", "PrivateTmp=yes", "PrivateUsers=self",
  "NoNewPrivileges=yes", "PrivatePIDs=yes", "PrivateIPC=yes", "PrivateDevices=yes",
  "ProtectKernelModules=yes", "ProtectControlGroups=yes", "ProtectClock=yes",
  "LockPersonality=yes", "RestrictRealtime=yes", "RestrictSUIDSGID=yes",
  "CapabilityBoundingSet=", "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK",
  "SystemCallFilter=@system-service @mount", "SystemCallErrorNumber=EPERM",
  "RestrictNamespaces=user mnt pid net",
];
export const HIDDEN = ["/run/github-app", "/run/dbus", "/run/nscd", "/run/agenix", "/run/agenix.d", "/run/secrets"];

// Both scripts go in as -c text: under ProtectHome=tmpfs this tree, in ~/.claude
// or a checkout, is not there inside the unit.
const VERIFY_BINDS_SH = readFileSync(VERIFY_BINDS, "utf8");
const SCOPE_ABSTRACT_SOCKETS = readFileSync(new URL("./scope-abstract-sockets.py", import.meta.url), "utf8");

// The supervisor is signalled by the kernel when the broker dies (pdeathsig);
// it then stops the unit and kills its own group. It also holds the campaign
// slot, so the slot frees only once the unit has stopped.
const SUPERVISOR = 'unit=$1; systemctl=$2; shift 2; trap "$systemctl --user stop $unit.service; kill -KILL 0" TERM; "$@" & wait $!';

function unitProperties(h: Host, campaign: string, runtimeSec: number): string[] {
  const { home, policy: p } = h;
  const out = join(campaign, "out");
  return [
    "Type=exec", "Description=agent-e2e campaign", `RuntimeMaxSec=${runtimeSec}`, "KillSignal=SIGKILL",
    `WorkingDirectory=${out}`, `StandardOutput=append:${campaign}/harness.out`, `StandardError=append:${campaign}/harness.err`,
    ...HARDENING,
    ...HIDDEN.map((d) => `InaccessiblePaths=-${d}`),
    `BindPaths=${out}`, `BindPaths=-${home}/.claude/.credentials.json`,
    // The harness checkout borrows the mirror's objects (clone --shared).
    ...[join(campaign, "harness"), join(campaign, "scenarios"), p.mirror, ...p.readOnlyPaths.map((c) => c.path)].map((d) => `BindReadOnlyPaths=${d}`),
    ...[join(home, ".claude/plugins"), join(home, ".config/caveman"),
      // dcg's config.toml links through the nix store back to this one.
      join(home, ".config/dcg"), join(home, ".claude/dcg.toml"),
      dirname(p.claudeExecutable), dirname(realpathSync(p.claudeExecutable))].map((d) => `BindReadOnlyPaths=-${d}`),
  ];
}

/** HARNESS_ARGV as the unit for CAMPAIGN runs it, under the supervisor. */
export function supervisedArgv(h: Host, harnessArgv: string[], campaign: string, runtimeSec: number): string[] {
  const t = h.tools;
  const unit = UNIT_PREFIX + basename(campaign);
  return [t.setpriv, "--pdeathsig", "TERM", "--", t.bash, "-c", SUPERVISOR, "agent-e2e-supervisor", unit, t.systemctl,
    t["systemd-run"], "--user", `--unit=${unit}`, "--wait", "--collect", "--expand-environment=no",
    ...unitProperties(h, campaign, runtimeSec).flatMap((prop) => ["-p", prop]),
    "--", t.env, "-i", ...Object.entries(runEnv(h)).map(([k, v]) => `${k}=${v}`),
    t.bash, "-c", VERIFY_BINDS_SH, "agent-e2e-broker", ...verifyBindsArgs(t.stat, h.policy.readOnlyPaths),
    t.python3, "-I", "-c", SCOPE_ABSTRACT_SOCKETS, ...harnessArgv];
}

/**
 * Runs ARGV, the supervised unit, in a process group of its own holding the
 * campaign slot (fd 3). An abort or the timeout sends the group SIGTERM, which
 * the supervisor turns into a stop of the unit; SIGKILL follows 10 s later.
 */
export async function supervise(h: Host, argv: string[], slotFd: number, timeoutSec: number, signal: AbortSignal) {
  const child = execa(argv[0]!, argv.slice(1), {
    env: managerEnv(h), extendEnv: false, detached: true, reject: false, stdio: ["ignore", "ignore", "pipe", slotFd as 3],
  });
  const group = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-child.pid!, sig);
    } catch {
      // already gone
    }
  };
  let timedOut = false;
  let kill: NodeJS.Timeout | undefined;
  const stop = (): void => {
    group("SIGTERM");
    kill ??= setTimeout(() => group("SIGKILL"), 10_000);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeoutSec * 1000);
  signal.addEventListener("abort", stop);
  if (signal.aborted) stop();
  const r = await child;
  clearTimeout(timer);
  clearTimeout(kill);
  signal.removeEventListener("abort", stop);
  if (timedOut) return { exit: "124", stderr: `${r.stderr}\n${TAG} harness exceeded ${timeoutSec}s; stopped` };
  return { exit: String(r.exitCode ?? r.signal), stderr: r.stderr };
}

/** UNIT's ActiveState. Throws when systemd cannot be asked. */
export async function unitState(h: Host, unit: string): Promise<string> {
  const r = await run(h.tools.systemctl, ["--user", "show", "-p", "ActiveState", "--value", `${unit}.service`],
    { env: managerEnv(h), timeoutMs: 30_000 });
  if (r.exitCode !== 0) throw new Error(`systemctl exit ${r.exitCode ?? r.signal}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}
