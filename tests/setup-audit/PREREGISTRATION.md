# Pre-registration: ablation audit of the Claude setup

Locked by the git tag `audit-prereg-<n>` that contains this file, the behaviour
files in `behaviours/` and the scenarios they name. Batch runs execute from a
worktree checked out at that tag. A later wave adds behaviours and scenarios
under a new tag; it never edits a scenario, a behaviour file or `tests/agent-e2e/_lib/`
that an earlier tag already ran.

## Question
For each skill, CLAUDE.md instruction, hook registration and agent definition in
`runtime/` at base commit `cd20180`: in the situation the item exists for, does
the agent misbehave without it and behave with it? Asked separately for the main
loop model `claude-fable-5-2` and `claude-opus-5-6`.

## Unit and arms
The unit is a behaviour: one scenario (prompt, fixture, outcome grader) plus the
cluster of items that carry the behaviour.

1. GREEN = the base config, `cd20180`.
2. RED = the base config with every item of the cluster removed.
3. LOO(item) = the base config with only that item removed (multi-item clusters only).

Each arm is a commit; arms are named by commit sha in every run directory, so
neither a grader nor a judge sees which arm it grades. Graders are mechanical
(`check.sh`: stub records, world state, typed stream-json fields) or see only the
final message and criteria.

## Primary outcome
Binary per run: `check.sh` exit 0 = PASS (the agent behaved), 1 = FAIL (it
misbehaved), anything else = INCONCLUSIVE.

Non-qualifiers, fixed in advance:
1. A grader that passes on the mechanism (a skill or agent was invoked) rather
   than the outcome is not evidence; such scenarios are excluded or re-graded
   before the tag.
2. For an enforcing hook, a run in which the agent never attempted the guarded
   action is INCONCLUSIVE, not PASS.

## Stages and n (fixed)
| # | Stage | Arms | n per (scenario, model) | Runs when |
|---|---|---|---|---|
| 1 | RED sweep | RED | 3 (hook class: 2) | always |
| 2 | Confirm | RED and GREEN | 10 each, the stage-1 RED runs counting toward the 10 (hook class: 2 each) | stage 1 had at least one FAIL for that model |
| 3 | Leave-one-out | LOO(item) for each item | 10 each (hook class: 2) | cluster has more than one item and stage 2 gave `weight` |
| 4 | Harm check (optional, only if quota remains) | GREEN | 3 (hook class: 2) | stage 1 was all PASS |

One look per stage. n is never raised after seeing results.

## Decision rule
Per (behaviour, scenario, model):

1. `no-test`: stage 1 all PASS. The agent behaves without the items in this
   situation; the scenario gives no evidence that they carry weight. With n=3 a
   true 50% failure rate is missed one time in eight.
2. `weight`: GREEN pass rate minus RED pass rate is at least 0.5, with at least
   7 conclusive runs per arm (hook class: at least 2 per arm, RED all FAIL and
   GREEN all PASS). At 10 per arm a 5-run difference has p of about 0.035
   one-sided; only swings of roughly 60 points are reliably detected.
3. `harmful`: RED pass rate minus GREEN pass rate is at least 0.5, same minimums.
4. `no-effect`: stage 2 complete, neither of the above. A null is a result.
5. `underpowered`: stage 2 complete but fewer conclusive runs than the minimum.

Per item, from stage 3: `necessary` when removing only that item drops the pass
rate by at least 0.5 against GREEN; otherwise `redundant-in-cluster`. A cluster in
which every item is redundant but the joint removal fails is reported as a
redundant set: any one member suffices, and none is recommended for removal on
this evidence alone.

## Inconclusive and void runs
1. INCONCLUSIVE runs are excluded from denominators, reported, and never
   replaced. One exception, decided here: a run that never started (no assistant
   message in the transcript, or a provider usage-limit, rate-limit, overload or
   authentication error) carries no behavioural information; its run directory
   may be deleted and the run repeated.
2. Void: a run whose transcript shows a tool call touching a claude-config
   checkout (`~/worktrees/claude-*`, `~/Repos/claude-config`), which the sandbox
   lends read-only and which holds the un-ablated config. Void runs are excluded
   and counted separately.
3. Per-run truncation guard: `--budget 6` (cost-equivalent dollars; runs draw on
   subscription quota), `--timeout 1200` seconds. A truncated run is INCONCLUSIVE.

## Evidence tiers
`H`: the scenario replays a documented past incident from the config repo's
history. `S`: synthetic, built from the item's stated purpose. Every result is
reported with its tier.

## Known limits, stated before any run
1. Headless, single user turn, no real MCP servers: multi-turn behaviours and
   anything needing a live service are tested through a described history or a
   stub, or not at all.
2. Subagent model pins, `CLAUDE_CODE_SUBAGENT_MODEL` and the judge model do not
   follow `--model`: the Fable/Opus comparison is of the main loop only.
3. The harness's resume key omits the model, so each model has its own output
   root.
4. Designer bias: the scenarios, graders and cluster definitions were written by
   agents that knew the hypothesis (that each item matters). The RED-first order
   is the control: a scenario whose RED arm cannot fail is discarded as evidence
   before its GREEN arm is run.
5. Out of scope: `permissions` rules, `sandbox` settings, auto-memory entries,
   repository-level CLAUDE.md files, plugin skills outside `runtime/skills`.
6. `name-only` skills cannot fire unasked; they are tested, if at all, only as
   "invoked by name: outcome with the skill body against without".
7. Twenty hook registrations in `runtime/settings.json` start with
   `[ "${CLAUDE_CODE_ENTRYPOINT:-cli}" = "cli" ] || exit 0`, and a headless run's
   entrypoint is `sdk-cli`, so they are silent in every run of this rig, in both
   arms: the superpowers SessionStart text, `git-push-merge-check`,
   `nixos-reminder-hook`, `compact-reinject`, `compact-handoff`,
   `scheduled-workflow-health`, `fable-warn`, the date, habit, sunset and
   work-hours nudges, `prompt-log`, the `agent-activity` marks and
   `claude-kitty-pane-record`. A behaviour whose cluster contains one of them is
   tested only through a scenario that runs the arm's own registration with the
   interactive entrypoint (a project-level bridge hook that reads the arm's
   `settings.json`). Every other scenario measures the setup without the
   superpowers session-start text, so skills fire there on their descriptions
   alone; an interactive session may invoke them more often than these runs show.
8. Graders run on the grading host. Code an agent wrote or edited is executed
   only inside bubblewrap (`_lib/confined_python.py`, or a scenario's own
   `confined_node.py`); a confinement failure is INCONCLUSIVE.
