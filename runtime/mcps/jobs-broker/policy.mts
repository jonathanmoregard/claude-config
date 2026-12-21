// The srt policy a job runs under: the sandbox of the session that asked for
// it, from the sandbox settings and permission deny rules of every scope as
// Claude Code composes them, narrowed by the job repo's own project denies,
// with writes limited to the repo and the job caches.
import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import * as z from "zod";

import { loadConfig } from "../lib/config.mts";

const RIPGREP = "/run/current-system/sw/bin/rg";
const PROJECT_SETTINGS = [".claude/settings.json", ".claude/settings.local.json"];
// What Claude Code adds to srt's own denies for its cwd, which srt's CLI does
// not (measured, Claude Code 2.1.330 against srt 0.0.81).
const CLAUDE_CODE_CWD_DENIES = [...PROJECT_SETTINGS, ".claude/skills", ".claude/hooks", ".claude/output-styles", ".claude/workflows"];

const Strings = z.array(z.string());
const Permissions = z.looseObject({ deny: Strings.optional() });
const denyLists = { denyRead: Strings.optional(), denyWrite: Strings.optional() };
const deniedDomains = { deniedDomains: Strings.optional() };

// The user's sandbox block is the job's, minus its writes; it must be there.
const UserSettings = z.looseObject({
  sandbox: z.looseObject({
    filesystem: z.looseObject({ ...denyLists, allowRead: Strings.optional() }).optional(),
    network: z.looseObject(deniedDomains).optional(),
  }, { error: "no sandbox block; no job runs without the session's sandbox" }),
  permissions: Permissions.optional(),
});
// A managed scope is read like the others: its denies apply and its allows
// are ignored, since a job never gains more than the user scope allows. A
// lockdown flag is checked instead (refuseLockdowns): ignored, it would leave
// the job the user allows the session itself no longer has.
const ManagedSettings = z.looseObject({
  sandbox: z.looseObject({
    filesystem: z.looseObject({ ...denyLists, allowManagedReadPathsOnly: z.boolean().optional() }).optional(),
    network: z.looseObject({ ...deniedDomains, allowedDomains: Strings.optional(), allowManagedDomainsOnly: z.boolean().optional() }).optional(),
  }).optional(),
  permissions: Permissions.optional(),
});
type Managed = ReadonlyArray<readonly [string, z.output<typeof ManagedSettings>]>;
// A deny only narrows, so Claude Code takes one from any scope, the repo's own
// settings files included; nothing else in those files is trusted here.
const ProjectSettings = z.looseObject({
  sandbox: z.looseObject({ filesystem: z.looseObject(denyLists).optional(), network: z.looseObject(deniedDomains).optional() }).optional(),
  permissions: Permissions.optional(),
});
type Settings = z.output<typeof ProjectSettings>;

export interface Session {
  home: string;
  /** The session's project directory, whose project settings apply too. */
  project: string;
  /** Claude Code's user config dir (CLAUDE_CONFIG_DIR, else ~/.claude). */
  configDir: string;
  /** /etc/claude-code */
  managedDir: string;
}

export interface SrtPolicy {
  network: Record<string, unknown> & { deniedDomains: string[] };
  filesystem: { denyRead: string[]; allowRead: string[]; allowWrite: string[]; denyWrite: string[] };
  ripgrep: { command: string };
}

function read<S extends z.ZodType>(schema: S, path: string, required: boolean): z.output<S> | undefined {
  if (statSync(path, { throwIfNoEntry: false }) === undefined) {
    if (required) throw new Error(`${path} is missing; no job runs without the session's sandbox policy`);
    return undefined;
  }
  return loadConfig(schema, path);
}

function managedSources(dir: string): Array<[string, boolean]> {
  const dropins = join(dir, "managed-settings.d");
  let extra: string[] = [];
  try {
    extra = readdirSync(dropins).filter((n) => n.endsWith(".json")).sort().map((n) => join(dropins, n));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`cannot list ${dropins}: ${(e as Error).message}`);
  }
  return [[join(dir, "managed-settings.json"), false], ...extra.map((p): [string, boolean] => [p, true])];
}

// Claude Code's own reading of a rule's path when it builds its sandbox. A
// single leading slash is read both against the settings file's directory
// and against the project root: the two readings it has documented.
function rulePaths(content: string, settingsDir: string, root: string, home: string): string[] {
  if (content.includes("\\")) throw new Error(`rule path ${JSON.stringify(content)} has an escape this broker does not translate`);
  if (content.startsWith("//")) return [content.slice(1)];
  if (content.startsWith("/")) return [join(settingsDir, content.slice(1)), join(root, content.slice(1))];
  if (content === "~" || content.startsWith("~/")) return [join(home, content.slice(2))];
  return [join(root, content)];
}

interface Denies {
  denyRead: string[];
  denyWrite: string[];
  deniedDomains: string[];
}

function merge(into: Denies, path: string, settings: Settings, root: string, home: string, place: (p: string) => string = (p) => p): void {
  into.denyRead.push(...(settings.sandbox?.filesystem?.denyRead ?? []).map(place));
  into.denyWrite.push(...(settings.sandbox?.filesystem?.denyWrite ?? []).map(place));
  into.deniedDomains.push(...(settings.sandbox?.network?.deniedDomains ?? []));
  for (const rule of settings.permissions?.deny ?? []) {
    const [, tool, content] = /^([A-Za-z]+)(?:\((.*)\))?$/s.exec(rule.trim()) ?? [];
    if (tool === "WebFetch" && content?.startsWith("domain:")) {
      into.deniedDomains.push(content.slice("domain:".length));
    } else if (tool === "Read" || tool === "Edit" || tool === "Write") {
      if (!content) throw new Error(`${path}: deny rule ${JSON.stringify(rule)} names no path`);
      (tool === "Read" ? into.denyRead : into.denyWrite).push(...rulePaths(content, dirname(path), root, home));
    }
  }
}

const unique = (xs: string[]): string[] => [...new Set(xs)];

// Under allowManagedDomainsOnly the session reaches managed domains only, so
// every user domain must be one. Under allowManagedReadPathsOnly it reads
// managed paths only; a path's reading depends on its scope, so any user
// allowRead is refused rather than compared.
const HANDLED_NETWORK: ReadonlySet<string> = new Set(["allowedDomains", "deniedDomains", "allowManagedDomainsOnly"]);

// Managed and project settings outrank the user's in the session; the job runs on the
// user's network options, so any other option they set to a different value would leave
// the job wider than the session.
function refuseNarrowing(path: string, network: Record<string, unknown> | undefined, user: z.output<typeof UserSettings>): void {
  for (const [key, value] of Object.entries(network ?? {})) {
    if (!HANDLED_NETWORK.has(key) && JSON.stringify(value) !== JSON.stringify(user.sandbox.network?.[key])) {
      throw new Error(`${path} sets network.${key} differently from the user settings; the job cannot run under both`);
    }
  }
}

function refuseLockdowns(managed: Managed, user: z.output<typeof UserSettings>): void {
  const domains = new Set(managed.flatMap(([, m]) => m.sandbox?.network?.allowedDomains ?? []));
  const userDomains = user.sandbox.network?.["allowedDomains"];
  const outside = (Array.isArray(userDomains) ? userDomains : []).filter((d) => !domains.has(d));
  const userReads = user.sandbox.filesystem?.allowRead ?? [];
  for (const [path, m] of managed) {
    if (m.sandbox?.network?.allowManagedDomainsOnly && outside.length > 0) {
      throw new Error(`${path} sets allowManagedDomainsOnly; the user settings allow ${outside.join(", ")} beyond the managed domains`);
    }
    refuseNarrowing(path, m.sandbox?.network, user);
    if (m.sandbox?.filesystem?.allowManagedReadPathsOnly && userReads.length > 0) {
      throw new Error(`${path} sets allowManagedReadPathsOnly; the user settings allow reads this broker cannot check against it`);
    }
  }
}

// Globs go to srt as they are: it expands a read-deny glob and drops a
// write-deny glob on Linux, for a job as for the session.
export function srtPolicy(s: Session, repo: string, caches: string[]): SrtPolicy {
  const userPath = join(s.configDir, "settings.json");
  const user = read(UserSettings, userPath, true)!;
  const denies: Denies = { denyRead: [], denyWrite: [], deniedDomains: [] };
  merge(denies, userPath, user, repo, s.home);
  const managed: Managed = managedSources(s.managedDir).flatMap(([path, required]) => {
    const settings = read(ManagedSettings, path, required);
    return settings ? [[path, settings] as const] : [];
  });
  refuseLockdowns(managed, user);
  for (const [path, settings] of managed) merge(denies, path, settings, repo, s.home);
  for (const root of new Set([s.project, repo])) {
    for (const name of PROJECT_SETTINGS) {
      const project = read(ProjectSettings, join(root, name), false);
      if (project) refuseNarrowing(join(root, name), project.sandbox?.network, user);
      if (project) merge(denies, join(root, name), project, root, s.home, (p) => (p.startsWith("/") || p.startsWith("~/") ? p : join(root, p)));
    }
  }
  return {
    network: { ...user.sandbox.network, deniedDomains: unique(denies.deniedDomains) },
    filesystem: {
      denyRead: unique(denies.denyRead),
      allowRead: user.sandbox.filesystem?.allowRead ?? [],
      allowWrite: [repo, ...caches],
      denyWrite: unique([...denies.denyWrite, ...CLAUDE_CODE_CWD_DENIES.map((p) => join(repo, p))]),
    },
    ripgrep: { command: RIPGREP },
  };
}
