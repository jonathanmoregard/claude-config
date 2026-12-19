// nixos-config push gate.
//
// Two PRs deployed broken changes despite the SessionStart HARD RULE and the
// nixos-config-dev / nixos-agent-testing skills: #61 smoked a feature VM whose
// modules/nixos/feature-vm.nix the agent had stubbed, so the smoke ran against
// a mutated artefact; #57 ran only a grep-the-config gate and never pressed the
// key it changed. The shared failure is "build green" taken for "feature
// works"; this gate is the enforcement the prose is not.
//
// It fires on a push from any checkout whose remotes point at
// jonathanmoregard/nixos-config, and requires a `Pre-push checklist:` block in
// the HEAD commit message. `Type: pure-data` must have a diff free of risky
// markers; `Type: risky` must fill every field, and its `feature-vm.nix
// modified` and `Rebased on origin/main` claims are checked against the diff
// and the merge base. `Override: [skip-vm-gate] <reason>` bypasses it, visibly
// in `git log`. A push of `main` is refused outright.
//
// It fails closed: a git question it cannot get answered (remotes, branch,
// message, diff, merge base) refuses the push. Only a path git reports as no
// usable repository, or a repository whose remotes are all elsewhere, passes
// unexamined.
import { capture } from "./process.mts";
import { sanitizedGitEnv } from "./gitops.mts";
import { abspath, decodeLenient, expanduser, pyHead, pyReprStr, pyStrip, RE, splitlines } from "./py.mts";

const { s: S, S: NS, b: B, w: W, dot: D, bol: BOL, eol: EOL } = RE;

// GitHub owner and repository names are case-insensitive.
const NIXOS_REPO_REMOTE_PATTERNS = [/[:/]jonathanmoregard\/nixos-config(?:\.git)?\/?$/i];

const RISKY_MARKERS_SRC = `${B}mkIf${B}|${B}optionals${B}|${B}ExecStart|writeShellApplication|writeShellScriptBin`
  + `|pass_selection_to_program|${B}microvm${B}|${B}virtiofsd${B}|networking\\.useDHCP|activationScripts?`
  + `|systemd\\.(?:services|timers|user\\.services)\\.|${B}sh${S}+-c${S}+|${B}bash${S}+-c${S}+`;
const CHECKLIST_HEADER_SEARCH = new RegExp(`${BOL}Pre-push checklist:${S}*${EOL}`, "u");
const CHECKLIST_HEADER_LINE = new RegExp(`^Pre-push checklist:${S}*$`, "u");
// Field lines are top-level only (`^-`), so indented sub-bullets inside a
// multi-line value do not overwrite the parent field map.
const CHECKLIST_FIELD = new RegExp(`^-${S}*([^:\\n]+?)${S}*:${S}*(${D}*)$`, "u");
const INLINE_COMMENT = new RegExp(`${S}+#${D}*$`, "u");
const OVERRIDE = new RegExp(`${BOL}Override:${S}*\\[skip-vm-gate\\]${S}*(${NS}${D}+)${EOL}`, "u");
// `<placeholder>` template hints left unfilled count as empty.
const TEMPLATE_PLACEHOLDER = new RegExp(`^<${D}*>$`, "u");
const FEATURE_VM_FILE_IN_DIFF = new RegExp(`${BOL}diff --git ${D}*modules/nixos/feature-vm\\.nix${B}`, "u");
const PUSH_RE = new RegExp(`${B}git${S}+(?:-C${S}+${NS}+${S}+)?(?:(?:${W}|-)+${S}+)*push${B}`, "u");
const DRY_RUN = new RegExp(`(?:^|${S})--dry-run(?:${S}|$)`, "u");
const CD_RE = new RegExp(`^cd${S}+(${D}+?)${S}*$`, "u");
const DASH_C_RE = new RegExp(`${B}git${S}+(?:[^\\n;|&]*?${S}+)?-C${S}+(${NS}+)`, "u");

export const NIXOS_GATE_HELP =
  "nixos-config push gate refused this push (remote points at "
  + "jonathanmoregard/nixos-config).\n\n"
  + "HEAD commit message must contain a 'Pre-push checklist:' block.\n"
  + "Template (copy verbatim, then fill values):\n\n"
  + "  Pre-push checklist:\n"
  + "  - Type: pure-data           # OR 'risky' for branching/multistep/runtime\n"
  + "  - Rebased on origin/main: yes\n"
  + "  - Local gate: nix build .#checks.x86_64-linux.dellan-vm rc=0\n"
  + "  - Interactive smoke (nixos-agent-testing): <yes — cmd + observed | N/A — reason>\n"
  + "  - Advisor review (advice-refine-test-loop): <yes — rounds + verdict | N/A — reason>\n"
  + "  - feature-vm.nix modified: no    # MUST match actual diff\n"
  + "  - Risky markers in diff: <list, or 'none'>\n"
  + "  - Behavioural evidence: <what you actually exercised — command + observed output>\n\n"
  + "For 'Type: pure-data' (package add, version bump, comment), only Type +\n"
  + "brief justification are required; diff is verified to have no risky markers.\n\n"
  + "Bypass (audited): add 'Override: [skip-vm-gate] <reason>' to commit message.\n";

/** Split on `&&`, `||`, `;`, `|`, `&` and newlines outside quotes. */
export function pipelineSubcommands(cmd: string): string[] {
  const parts: string[] = [];
  let current = "";
  let single = false;
  let double = false;
  for (let i = 0; i < cmd.length;) {
    const ch = cmd[i] ?? "";
    if (ch === "\\" && i + 1 < cmd.length && !single) {
      current += cmd.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "'" && !double) { single = !single; current += ch; i++; continue; }
    if (ch === '"' && !single) { double = !double; current += ch; i++; continue; }
    if (!single && !double) {
      const two = cmd.slice(i, i + 2);
      if (two === "&&" || two === "||") { parts.push(pyStrip(current)); current = ""; i += 2; continue; }
      if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") { parts.push(pyStrip(current)); current = ""; i++; continue; }
    }
    current += ch;
    i++;
  }
  if (current) parts.push(pyStrip(current));
  return parts.filter((p) => p);
}

/** Pipeline split that also strips subshell parentheses. */
function nixosPipelineSubcommands(command: string): string[] {
  const out: string[] = [];
  for (const sub of pipelineSubcommands(command)) {
    let s = pyStrip(sub);
    while (s.startsWith("(")) s = s.slice(1).replace(new RegExp(`^${S}+`, "u"), "");
    while (s.endsWith(")")) s = s.slice(0, -1).replace(new RegExp(`${S}+$`, "u"), "");
    if (s) out.push(s);
  }
  return out;
}

function cdTarget(command: string): string | null {
  let last: string | null = null;
  for (const sub of nixosPipelineSubcommands(command)) {
    const m = CD_RE.exec(sub);
    if (!m) continue;
    let raw = pyStrip(m[1] ?? "");
    if (raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))) {
      raw = raw.slice(1, -1);
    } else if (raw === '"' || raw === "'") raw = "";
    last = abspath(expanduser(raw));
  }
  return last;
}

export function remoteIsNixosConfig(url: string): boolean {
  const u = pyStrip(url ?? "");
  return u !== "" && NIXOS_REPO_REMOTE_PATTERNS.some((p) => p.test(u));
}

/**
 * Host git without hooks, fsmonitor or lazy fetches (a promisor remote would
 * run the repository's transport, core.sshCommand included); output decoded
 * with replacement (binary diffs must not crash the gate).
 */
async function nixosGit(worktree: string, args: readonly string[], timeoutMs = 10_000): Promise<[number, string, string]> {
  try {
    const done = await capture(
      ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", worktree, ...args],
      { env: { ...sanitizedGitEnv(), GIT_NO_LAZY_FETCH: "1" }, timeoutMs },
    );
    if (done.timedOut) return [-1, "", `Command timed out after ${timeoutMs / 1000} seconds`];
    return [done.rc, decodeLenient(done.stdout), decodeLenient(done.stderr)];
  } catch (exc) {
    return [-1, "", String((exc as Error).message ?? exc)];
  }
}

/** The push is refused with this text: the gate could not get the answer it needs. */
class GateRefusal extends Error {}

function cannot(what: string, worktree: string, rc: number, stderr: string): GateRefusal {
  return new GateRefusal(`nixos push gate: could not ${what} in ${pyReprStr(worktree)} (git exited ${rc}: `
    + `${pyReprStr(pyHead(pyStrip(stderr), 160))}), so this push is refused rather than passed unchecked.`);
}

// Non-zero exits that answer "no repository here", so no push from the path can be a nixos-config push.
const UNUSABLE_PATH = ["not a git repository", "cannot change to", "detected dubious ownership"];

async function repoHasNixosRemote(root: string): Promise<boolean> {
  const [rc, out, err] = await nixosGit(root, ["remote", "-v"]);
  if (rc !== 0) throw cannot("list the remotes", root, rc, err);
  return splitlines(out).some((line) => {
    const parts = pyStrip(line).split(new RegExp(`${S}+`, "u"));
    return parts.length >= 2 && remoteIsNixosConfig(parts[1] ?? "");
  });
}

/** Last `cd` target, then `git -C <path>`, then this process's cwd. */
function candidateRepoPaths(command: string): string[] {
  const candidates: string[] = [];
  const cd = cdTarget(command);
  if (cd) candidates.push(cd);
  const m = DASH_C_RE.exec(command);
  if (m) candidates.push(abspath(expanduser((m[1] ?? "").replace(/^["']+|["']+$/g, ""))));
  try { candidates.push(process.cwd()); } catch { /* no cwd */ }
  return [...new Set(candidates.filter((p) => p))];
}

async function resolveTargetRepo(command: string): Promise<string | null> {
  for (const path of candidateRepoPaths(command)) {
    const [rc, toplevel, err] = await nixosGit(path, ["rev-parse", "--show-toplevel"]);
    if (rc > 0 && UNUSABLE_PATH.some((m) => err.toLowerCase().includes(m))) continue;
    if (rc !== 0) throw cannot("tell whether the path is a git working tree", path, rc, err);
    const root = pyStrip(toplevel);
    if (root && (await repoHasNixosRemote(root))) return root;
  }
  return null;
}

function commandPushes(command: string): boolean {
  return nixosPipelineSubcommands(command).some((sub) => PUSH_RE.test(sub) && !DRY_RUN.test(sub));
}

/** The `Pre-push checklist:` field map, keys lowercased; null when the header is missing. */
export function parseChecklist(message: string): Record<string, string> | null {
  if (!CHECKLIST_HEADER_SEARCH.test(message)) return null;
  const fields: Record<string, string> = {};
  let inBlock = false;
  for (const line of splitlines(message)) {
    if (CHECKLIST_HEADER_LINE.test(line)) { inBlock = true; continue; }
    if (!inBlock) continue;
    const stripped = pyStrip(line);
    if (stripped === "" || stripped.startsWith("#")) continue;
    const m = CHECKLIST_FIELD.exec(line);
    if (m) {
      fields[pyStrip(m[1] ?? "").toLowerCase()] = pyStrip(pyStrip(m[2] ?? "").replace(INLINE_COMMENT, ""));
      continue;
    }
    break;
  }
  return fields;
}

const REQUIRED_RISKY_FIELDS = [
  "rebased on origin/main",
  "local gate",
  "interactive smoke (nixos-agent-testing)",
  "advisor review (advice-refine-test-loop)",
  "feature-vm.nix modified",
  "risky markers in diff",
  "behavioural evidence",
];

/**
 * The raw message of HEAD, read from the object itself: `git log` would run
 * the repository's gpg.program for a signed commit under log.showSignature.
 */
async function headMessage(worktree: string): Promise<string> {
  const [rc, raw, err] = await nixosGit(worktree, ["cat-file", "commit", "HEAD"]);
  if (rc !== 0) throw cannot("read the HEAD commit message", worktree, rc, err);
  // Header continuation lines (a gpgsig block) start with a space, so the first blank line ends the header.
  const end = raw.indexOf("\n\n");
  return end < 0 ? "" : raw.slice(end + 2);
}

/** Rejection text for a push of a nixos-config branch, or null. */
export async function checkNixosPush(command: string): Promise<string | null> {
  if (!commandPushes(command)) return null;
  try {
    return await checkResolvedPush(command);
  } catch (exc) {
    if (exc instanceof GateRefusal) return exc.message;
    throw exc;
  }
}

async function checkResolvedPush(command: string): Promise<string | null> {
  const worktree = await resolveTargetRepo(command);
  if (!worktree) return null;
  const [brc, branch, berr] = await nixosGit(worktree, ["branch", "--show-current"]);
  if (brc !== 0) throw cannot("read the current branch", worktree, brc, berr);
  if (pyStrip(branch) === "main") {
    // The broker pushes the current branch to its own name, so this lands on
    // main, which auto-deploys as root and whose protection does not bind
    // admins. No checklist or Override applies.
    return "nixos push gate: this push would update nixos-config `main` "
      + "directly. main auto-deploys as root and its upstream protection "
      + "does not bind admins. Push a feature branch and open a pull "
      + "request instead.";
  }
  const msg = await headMessage(worktree);
  const override = OVERRIDE.exec(msg);
  if (override) {
    process.stderr.write(`[git-broker] nixos push gate: bypass via Override: [skip-vm-gate] ${pyReprStr(pyHead(pyStrip(override[1] ?? ""), 120))}\n`);
    return null;
  }
  const fields = parseChecklist(msg);
  if (fields === null) return NIXOS_GATE_HELP;

  let [drc, diff] = await nixosGit(worktree, ["diff", "--no-ext-diff", "--no-textconv", "origin/main...HEAD"], 15_000);
  if (drc !== 0 || !diff) {
    const [rc2, diff2, err2] = await nixosGit(worktree, ["diff", "--no-ext-diff", "--no-textconv", "main...HEAD"], 15_000);
    if (rc2 === 0) diff = diff2;
    else if (drc !== 0) throw cannot("diff HEAD against origin/main or main", worktree, rc2, err2);
  }
  const risky = diff ? [...diff.matchAll(new RegExp(RISKY_MARKERS_SRC, "gu"))].map((m) => m[0]) : [];
  const touchesFeatureVm = diff ? FEATURE_VM_FILE_IN_DIFF.test(diff) : false;
  const type = (fields["type"] ?? "").toLowerCase();

  if (type === "pure-data") {
    const reasons: string[] = [];
    if (risky.length > 0) {
      const hits = [...new Set(risky)].sort((a, c) => (a < c ? -1 : a > c ? 1 : 0));
      reasons.push(`diff contains risky markers: ${hits.slice(0, 8).join(", ")}`);
    }
    if (touchesFeatureVm) reasons.push("diff touches modules/nixos/feature-vm.nix (always 'Type: risky')");
    if (reasons.length > 0) {
      return "nixos push gate: checklist claims 'Type: pure-data' "
        + `but ${reasons.join("; ")}.\n`
        + "Update the checklist to 'Type: risky' and fill remaining fields, "
        + "OR remove the runtime/branching change from this PR.";
    }
    return null;
  }
  if (type !== "risky") {
    return `nixos push gate: checklist 'Type:' must be 'pure-data' or 'risky' (got: ${pyReprStr(type)}).\n\n${NIXOS_GATE_HELP}`;
  }
  const emptyOrPlaceholder = (v: string): boolean => !v || TEMPLATE_PLACEHOLDER.test(pyStrip(v));
  const missing = REQUIRED_RISKY_FIELDS.filter((k) => emptyOrPlaceholder(fields[k] ?? ""));
  if (missing.length > 0) {
    return `nixos push gate: missing, empty, or template-placeholder checklist fields: ${missing.join(", ")}.\n\n${NIXOS_GATE_HELP}`;
  }
  const fvClaim = (fields["feature-vm.nix modified"] ?? "").toLowerCase();
  const claimsNo = fvClaim.startsWith("no") || fvClaim === "n" || fvClaim === "false";
  if (claimsNo && touchesFeatureVm) {
    return "nixos push gate: checklist claims 'feature-vm.nix "
      + "modified: no' but the diff DOES touch modules/nixos/feature-vm.nix. "
      + "This is the load-bearing tell for hollow smoke evidence (cf. PR #61: "
      + "agent stubbed virtiofsd shares to make boot succeed, smoke ran against "
      + "a mutated artefact, not the prod path).\n"
      + "If the edit was needed to make the smoke test pass, state 'yes' + "
      + "explain why the prod code path was still exercised. If the edit is "
      + "unrelated, state 'yes (unrelated: <reason>)'.";
  }
  if ((fields["rebased on origin/main"] ?? "").toLowerCase().startsWith("yes")) {
    const [mbrc, mergeBase, mberr] = await nixosGit(worktree, ["merge-base", "HEAD", "origin/main"]);
    if (mbrc !== 0) throw cannot("check the 'Rebased on origin/main: yes' claim (merge-base)", worktree, mbrc, mberr);
    const [omrc, originMain, omerr] = await nixosGit(worktree, ["rev-parse", "origin/main"]);
    if (omrc !== 0) throw cannot("check the 'Rebased on origin/main: yes' claim (origin/main)", worktree, omrc, omerr);
    if (pyStrip(mergeBase) !== pyStrip(originMain)) {
      return "nixos push gate: checklist claims 'Rebased on "
        + "origin/main: yes' but `git merge-base HEAD origin/main` "
        + `(${pyStrip(mergeBase).slice(0, 12)}) != \`origin/main\` `
        + `(${pyStrip(originMain).slice(0, 12)}). Branch is behind main; `
        + "rebase before pushing.";
    }
  }
  return null;
}
