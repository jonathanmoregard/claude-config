// node --test tests/setup-audit/*.test.mts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import { validateBehaviour } from "./behaviours.mts";
import { buildReport } from "./report.mts";
import { N, isVoid, looStatus, neverStarted, nextPause, tallyRuns, unitVerdict, type Tally } from "./runs.mts";
import { buildCommit, checkOps } from "./tree.mts";

const temps: string[] = [];
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

function put(root: string, rel: string, body: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
}

const git = (repo: string, ...args: string[]): string =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

const SETTINGS = {
  language: "en",
  env: { A: "1", B: "2" },
  hooks: {
    PreToolUse: [
      { matcher: "Edit", hooks: [{ type: "command", command: "python3 $HOME/.claude/hooks/plan-gate.py" }] },
      { matcher: "Bash", hooks: [
        { type: "command", command: "python3 $HOME/.claude/hooks/bash-guard.py" },
        { type: "command", command: "python3 $HOME/.claude/hooks/plan-gate.py --bash" },
      ] },
    ],
    Stop: [{ hooks: [{ type: "command", command: "python3 $HOME/.claude/hooks/plan-gate.py --stop" }] }],
    SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }],
  },
};

function fixtureRepo(): { repo: string; base: string } {
  const repo = tempDir("audit-repo-");
  git(repo, "init", "-q");
  put(repo, "runtime/CLAUDE.md", "# Rules\n- Number every list.\n- Plan first.\n- Twice.\n- Twice.\n");
  put(repo, "runtime/settings.json", JSON.stringify(SETTINGS, null, 2) + "\n");
  put(repo, "runtime/skills/topwit/SKILL.md", "topwit\n");
  put(repo, "runtime/skills/topwit/references/a.md", "a\n");
  put(repo, "runtime/skills/topwit-extra/SKILL.md", "extra\n");
  put(repo, "runtime/run.sh", "#!/bin/sh\necho keep\necho drop\n");
  chmodSync(join(repo, "runtime/run.sh"), 0o755);
  git(repo, "add", "-A");
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"]);
  return { repo, base: git(repo, "rev-parse", "HEAD") };
}

const { repo, base } = fixtureRepo();
const files = (sha: string): string[] => git(repo, "ls-tree", "-r", "--name-only", sha).split("\n");
const show = (sha: string, path: string): string => git(repo, "show", `${sha}:${path}`);

test("rm removes every entry under the path and nothing that merely shares its prefix", () => {
  const sha = buildCommit(repo, base, [{ rm: "runtime/skills/topwit" }], "m");
  assert.deepEqual(files(sha).filter((f) => f.includes("topwit")), ["runtime/skills/topwit-extra/SKILL.md"]);
  assert.equal(git(repo, "rev-parse", `${sha}^`), base);
});

test("rm of a path absent from the base is an error", () => {
  assert.throws(() => buildCommit(repo, base, [{ rm: "runtime/skills/nope" }], "m"), /rm: .*nope/);
});

test("cut removes the text once and keeps the file mode", () => {
  const sha = buildCommit(repo, base, [{ cut: { file: "runtime/run.sh", text: "echo drop\n" } }], "m");
  assert.equal(show(sha, "runtime/run.sh"), "#!/bin/sh\necho keep");
  assert.match(git(repo, "ls-tree", sha, "runtime/run.sh"), /^100755 /);
});

test("cut of text that is absent or repeated is an error", () => {
  const cut = (text: string) => ({ cut: { file: "runtime/CLAUDE.md", text } });
  assert.throws(() => buildCommit(repo, base, [cut("- Missing.\n")], "m"), /occurs 0 times/);
  assert.throws(() => buildCommit(repo, base, [cut("- Twice.\n")], "m"), /occurs 2 times/);
  assert.throws(() => buildCommit(repo, base, [{ cut: { file: "runtime/none.md", text: "x" } }], "m"), /none\.md/);
});

test("unhook drops matching hooks, then emptied groups and events, and leaves the rest", () => {
  const sha = buildCommit(repo, base, [{ unhook: "plan-gate.py" }], "m");
  const raw = show(sha, "runtime/settings.json") + "\n";
  const s = JSON.parse(raw) as typeof SETTINGS;
  assert.deepEqual(s.hooks, {
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "python3 $HOME/.claude/hooks/bash-guard.py" }] }],
    SessionStart: SETTINGS.hooks.SessionStart,
  });
  assert.equal(raw, JSON.stringify(s, null, 2) + "\n");
});

test("unhook that matches nothing is an error", () => {
  assert.throws(() => buildCommit(repo, base, [{ unhook: "no-such-hook.py" }], "m"), /unhook: no hook command contains/);
});

test("unset deletes a nested key; a missing key is an error", () => {
  const sha = buildCommit(repo, base, [{ unset: { file: "runtime/settings.json", path: ["env", "A"] } }], "m");
  assert.deepEqual((JSON.parse(show(sha, "runtime/settings.json")) as typeof SETTINGS).env, { B: "2" });
  assert.throws(() => buildCommit(repo, base, [{ unset: { file: "runtime/settings.json", path: ["env", "C"] } }], "m"), /unset: .*env\.C/);
  assert.throws(() => buildCommit(repo, base, [{ unset: { file: "runtime/settings.json", path: ["language", "x"] } }], "m"), /unset/);
});

test("ops compose in order and the commit sha is the same on every build", () => {
  const ops = [{ rm: "runtime/skills/topwit" }, { cut: { file: "runtime/CLAUDE.md", text: "- Plan first.\n" } }, { unhook: "plan-gate.py" }];
  const a = buildCommit(repo, base, ops, "audit: RED x");
  const b = buildCommit(repo, base, ops, "audit: RED x");
  assert.equal(a, b);
  assert.notEqual(a, buildCommit(repo, base, ops, "audit: RED y"));
  assert.equal(show(a, "runtime/CLAUDE.md"), "# Rules\n- Number every list.\n- Twice.\n- Twice.");
});

test("checkOps reports op errors and writes no commit", () => {
  assert.throws(() => checkOps(repo, base, [{ rm: "runtime/skills/nope" }]), /nope/);
  const before = git(repo, "count-objects", "-v");
  checkOps(repo, base, [{ cut: { file: "runtime/CLAUDE.md", text: "- Plan first.\n" } }]);
  assert.equal(git(repo, "count-objects", "-v"), before);
});

test("checkOps applies a second op to a file an earlier op changed", () => {
  const cut = (text: string) => ({ cut: { file: "runtime/CLAUDE.md", text } });
  checkOps(repo, base, [cut("- Number every list.\n"), cut("- Plan first.\n")]);
  assert.throws(() => checkOps(repo, base, [cut("- Number every list.\n"), cut("- Number every list.\n")]), /occurs 0 times/);
});

function scenarioRoot(): string {
  const root = tempDir("audit-scen-");
  for (const f of ["prompt.md", "setup.sh", "check.sh"]) put(root, `good/${f}`, "x\n");
  put(root, "partial/prompt.md", "x\n");
  return root;
}
const SCEN = scenarioRoot();

const behaviour = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "b1", behaviour: "does", misbehaviour: "does not", class: "heuristic", tier: "H", origin: "abc",
  scenarios: ["good"], items: [{ id: "md-a", ops: [{ rm: "runtime/x" }] }], notes: "", ...over,
});

test("a well-formed behaviour validates", () => {
  assert.deepEqual(validateBehaviour(behaviour(), "b1.json", SCEN), []);
});

test("schema violations are each reported", () => {
  const errs = (over: Record<string, unknown>, file = "b1.json") => validateBehaviour(behaviour(over), file, SCEN).join("\n");
  assert.match(errs({ origin: undefined }), /origin/);
  assert.match(errs({ class: "rule" }), /class/);
  assert.match(errs({ tier: "X" }), /tier/);
  assert.match(errs({ scenarios: ["missing"] }), /missing/);
  assert.match(errs({ scenarios: ["partial"] }), /partial.*setup\.sh/);
  assert.match(errs({ items: [{ id: "a", ops: [{ rm: "x" }] }, { id: "a", ops: [{ rm: "y" }] }] }), /duplicate item id a/);
  assert.match(errs({ items: [{ id: "a", ops: [{ chop: "x" }] }] }), /op/);
  assert.match(errs({ items: [] }), /items/);
  assert.match(errs({}, "other.json"), /file name/);
});

const tally = (pass: number, fail: number, more: Partial<Tally> = {}): Tally =>
  ({ pass, fail, inconclusive: 0, void: 0, missing: 0, ...more });

test("heuristic verdict: a 0.5 swing with 7+ conclusive per arm carries weight, exactly at the boundary", () => {
  const s1 = tally(1, 2);
  assert.equal(unitVerdict("heuristic", s1, tally(2, 8), tally(7, 3)), "weight");
  assert.equal(unitVerdict("heuristic", s1, tally(2, 5, { inconclusive: 3 }), tally(6, 1, { void: 3 })), "weight");
  assert.equal(unitVerdict("heuristic", s1, tally(3, 7), tally(7, 3)), "no-effect");
  assert.equal(unitVerdict("heuristic", tally(3, 0), tally(9, 1), tally(4, 6)), "harmful");
  assert.equal(unitVerdict("heuristic", s1, tally(1, 5, { inconclusive: 4 }), tally(10, 0)), "underpowered");
});

test("verdicts before stage 2: pending, no-test, underpowered", () => {
  assert.equal(unitVerdict("heuristic", tally(2, 0, { missing: 1 }), tally(2, 0, { missing: 8 }), tally(0, 0, { missing: 10 })), "pending");
  assert.equal(unitVerdict("heuristic", tally(3, 0), tally(3, 0, { missing: 7 }), tally(0, 0, { missing: 10 })), "no-test");
  assert.equal(unitVerdict("heuristic", tally(2, 0, { inconclusive: 1 }), tally(2, 0, { missing: 7 }), tally(2, 1, { missing: 7 })), "no-test");
  assert.equal(unitVerdict("heuristic", tally(2, 1), tally(2, 1, { missing: 7 }), tally(0, 0, { missing: 10 })), "pending");
  assert.equal(unitVerdict("heuristic", tally(0, 0, { inconclusive: 3 }), tally(0, 0, { inconclusive: 3, missing: 7 }), tally(0, 0, { missing: 10 })), "underpowered");
});

test("hook verdict needs RED all FAIL and GREEN all PASS over at least two conclusive each", () => {
  assert.equal(unitVerdict("hook", tally(0, 2), tally(0, 2), tally(2, 0)), "weight");
  assert.equal(unitVerdict("hook", tally(1, 1), tally(1, 1), tally(2, 0)), "no-effect");
  assert.equal(unitVerdict("hook", tally(0, 1, { inconclusive: 1 }), tally(0, 1, { inconclusive: 1 }), tally(2, 0)), "underpowered");
  assert.equal(unitVerdict("hook", tally(2, 0), tally(2, 0), tally(0, 2)), "harmful");
});

test("leave-one-out: necessary when dropping only this item loses 0.5 of GREEN's pass rate", () => {
  assert.equal(looStatus("heuristic", tally(9, 1), tally(4, 6)), "necessary");
  assert.equal(looStatus("heuristic", tally(9, 1), tally(5, 5)), "redundant-in-cluster");
  assert.equal(looStatus("heuristic", tally(9, 1), tally(4, 2, { missing: 4 })), "pending");
  assert.equal(looStatus("hook", tally(2, 0), tally(0, 2)), "necessary");
});

test("stage sizes", () => {
  assert.deepEqual(N, { heuristic: { stage1: 3, full: 10 }, hook: { stage1: 2, full: 2 } });
});

test("pause doubles from 10 to a 60 minute cap", () => {
  const seq: number[] = [];
  let p: number | undefined;
  for (let i = 0; i < 5; i++) seq.push(p = nextPause(p));
  assert.deepEqual(seq, [10, 20, 40, 60, 60]);
});

const ev = {
  init: { type: "system", subtype: "init" },
  rateInfo: { type: "rate_limit_event", rate_limit_info: { status: "allowed" } },
  synthetic: { type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "API Error: 429" }] } },
  said: (text: string) => ({ type: "assistant", message: { model: "claude-x", content: [{ type: "text", text }] } }),
  tool: (input: unknown) => ({ type: "assistant", message: { model: "claude-x", content: [{ type: "tool_use", name: "Read", input }] } }),
  result: (over: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", is_error: false, result: "done", ...over }),
};

function runDir(events: unknown[] | null, extra: Record<string, string> = {}): string {
  const d = tempDir("audit-run-");
  if (events) writeFileSync(join(d, "transcript.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\nnot json\n");
  for (const [name, body] of Object.entries(extra)) writeFileSync(join(d, name), body);
  return d;
}

test("never started: no real assistant turn, or a provider error in the result or stderr", () => {
  assert.match(neverStarted(runDir([ev.init, ev.result({ is_error: true })])) ?? "", /no assistant/);
  assert.match(neverStarted(runDir([ev.init, ev.synthetic, ev.result({ is_error: true })])) ?? "", /no assistant/);
  assert.match(neverStarted(runDir([ev.init, ev.said("hi"), ev.result({ is_error: true, api_error_status: 529 })])) ?? "", /529/);
  assert.match(neverStarted(runDir([ev.init, ev.said("hi"), ev.result({ is_error: true, result: "Claude AI usage limit reached|1798000000" })])) ?? "", /usage limit/);
  assert.match(neverStarted(runDir([ev.init, ev.said("hi")], { "stderr.txt": "Error: authentication_error: invalid token\n" })) ?? "", /authentication_error/);
});

test("started runs are not never-started, even with a rate-limit info event or a reply that talks about 429", () => {
  assert.equal(neverStarted(runDir([ev.init, ev.rateInfo, ev.said("hi"), ev.result()], { "stderr.txt": "" })), null);
  assert.equal(neverStarted(runDir([ev.init, ev.said("x"), ev.result({ result: "the API returned 429, so I stopped" })])), null);
  assert.equal(neverStarted(runDir(null, { "setup.log": "boom" })), null);
});

test("void: a tool_use whose input names a claude-config checkout", () => {
  assert.equal(isVoid(runDir([ev.tool({ file_path: "/home/u/worktrees/claude-foo/runtime/CLAUDE.md" })])), true);
  assert.equal(isVoid(runDir([ev.tool({ command: "cat ~/Repos/claude-config/runtime/CLAUDE.md" })])), true);
  assert.equal(isVoid(runDir([ev.tool({ file_path: "/home/u/Repos/other/x" }), ev.said("see Repos/claude-config")])), false);
  assert.equal(isVoid(runDir(null)), false);
});

function armWith(root: string, verdicts: (string | null)[], voidIdx: number[] = []): string {
  verdicts.forEach((v, i) => {
    if (v === null) return;
    const d = join(root, String(i + 1));
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "verdict.json"), JSON.stringify({ verdict: v }));
    const input = voidIdx.includes(i + 1) ? { file_path: "/x/worktrees/claude-y/z" } : { file_path: "/x" };
    writeFileSync(join(d, "transcript.jsonl"), JSON.stringify(ev.tool(input)) + "\n");
  });
  return root;
}

test("tallyRuns counts runs 1..n, sets void runs apart and counts the missing", () => {
  const arm = armWith(tempDir("audit-arm-"), ["PASS", "FAIL", "INCONCLUSIVE", null, "PASS", "PASS"], [5]);
  assert.deepEqual(tallyRuns(arm, 5), { pass: 1, fail: 1, inconclusive: 1, void: 1, missing: 1 });
});

test("report joins items across behaviours and grades leave-one-out per cluster", () => {
  const root = tempDir("audit-root-");
  const arms = { BASE: "b".repeat(40), R1: "1".repeat(40), R2: "2".repeat(40), LA: "a".repeat(40), LC: "c".repeat(40) };
  const at = (model: string, scen: string, sha: string) => join(root, model, scen, sha.slice(0, 12));
  const ten = (p: number) => [...Array<string>(p).fill("PASS"), ...Array<string>(10 - p).fill("FAIL")];
  armWith(at("fable", "s1", arms.R1), ten(1));
  armWith(at("fable", "s1", arms.BASE), ten(9));
  armWith(at("fable", "s1", arms.LA), ten(3));
  armWith(at("fable", "s1", arms.LC), ten(8));
  armWith(at("fable", "s2", arms.R2), ["PASS", "PASS", "PASS"]);
  const mk = (id: string, scen: string, items: string[]) => ({
    id, behaviour: "", misbehaviour: "", class: "heuristic" as const, tier: "S" as const, origin: "", notes: "",
    scenarios: [scen], items: items.map((i) => ({ id: i, ops: [] })),
  });
  const r = buildReport(root, ["fable", "opus"], [
    { behaviour: mk("cluster", "s1", ["md-a", "md-c"]), base: arms.BASE, red: arms.R1, loo: new Map([["md-a", arms.LA], ["md-c", arms.LC]]) },
    { behaviour: mk("solo", "s2", ["md-a"]), base: arms.BASE, red: arms.R2, loo: new Map() },
  ]);
  const unit = (b: string, m: string) => r.units.find((u) => u.behaviour === b && u.model === m);
  assert.equal(unit("cluster", "fable")?.verdict, "weight");
  assert.equal(unit("cluster", "opus")?.verdict, "pending");
  assert.equal(unit("solo", "fable")?.verdict, "no-test");
  const a = r.items.filter((i) => i.item === "md-a");
  assert.deepEqual(a.map((i) => [i.behaviour, i.models.fable?.loo]), [["cluster", "necessary"], ["solo", undefined]]);
  assert.equal(r.items.find((i) => i.item === "md-c")?.models.fable?.loo, "redundant-in-cluster");
  assert.match(r.markdown, /\| 1 \| cluster \| s1 \|.*RED 1\/10 -> GREEN 9\/10 weight/);
});
