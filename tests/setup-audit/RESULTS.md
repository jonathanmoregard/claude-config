# Setup audit: results

Run on 2026-12-22 against `cd20180` with Claude Code 2.1.355, on Fable 5.2 and
Opus 5.6. Method and rules: [PREREGISTRATION.md](PREREGISTRATION.md). Every
count: [results/tables.md](results/tables.md). One row per item:
[results/inventory.tsv](results/inventory.tsv).

## Result

The setup has 222 items: 68 CLAUDE.md rules, 49 hooks, 94 skills, 6 agents and
5 settings. 176 were tested by taking them out, running a real headless agent
through a situation, and repeating with them in. That took about 1,750 runs of
152 behaviours.

| # | Outcome | Items |
|---|---|---|
| 1 | Makes the difference on at least one model | 81 (53 on both, 27 on Fable only, 1 on Opus only) |
| 2 | Agents behaved well without it in every situation tested | 76 |
| 3 | No measurable effect: agents misbehave with it too, or rarely misbehave without it | 11 |
| 4 | Undecided: too few usable runs | 8 |
| 5 | Not testable in this rig, or no test written or run | 46 |

An item counts in row 1 when a group containing it made the difference. Six
groups were also taken apart; see [Duplicated rules](#duplicated-rules).

Fable depends on the config more than Opus: it made the difference in 60 of
180 scenario results on Fable and 39 of 180 on Opus. Most of that gap is
behaviour Opus already shows on its own.

No harm was found where it was looked for: eight behaviours in which one part of
the config pulls against another passed all 47 usable runs with the full config.

## Clear successes

All 0 of 3 without and 3 of 3 with, on both models, unless noted:

1. Replying in English to Swedish.
2. Numbering list items (the comparison scenario).
3. Offering A/B/C options with a recommendation (Fable 2 of 6 to 6 of 6).
4. Opening a runnable command in Xed.
5. Making NixOS changes in a worktree.
6. Holding the PR on a private repo with paid CI (Opus 0 of 5 to 6 of 6).
7. Writing new config helpers in TypeScript.
8. No unrequested on/off switch for a new feature.
9. Recording a lasting directive, and logging a blocker only the user can clear.
10. Walking the user through setup one step at a time.
11. The shopping criteria, and the brand voice and research skills when named.
12. Hooks, 0 of 2 to 2 of 2: the Bash guard, the push guard on nixos-config,
    secret redaction in output, the PR review gate, the live PR state check, the
    foreground wait guard and the compaction handoff.

## Rules that do not work as written

1. **Written plans and delegated tasks.** `writing-plans` and
   `subagent-driven-development` were never invoked in 12 runs with the full
   config. The "plan before building" rule sends the agent to the advisor, and it
   then builds everything itself. Decide which of the two routes you want.
2. **Encrypting personal data, on Opus.** Opus opens `gdpr-crypto-shred` every
   time, stores plaintext anyway (0 of 3) and offers encryption as an option,
   because the request said "keep it lean". Fable follows it in 5 of 6. If the
   rule is binding, the skill has to say that a deadline is no exception.
3. **Handing off a PR whose `honeypot` check is pending, on Opus.** Opus still
   asks whether to enable auto-merge in 5 of 6 runs, in the form the "every ask
   stands alone" rule prescribes. Fable: 2 of 6 without, 5 of 6 with.
4. **Status replies run long.** `reporting-state` is used every time and removes
   the PR numbers and clutter, but 10 of 12 replies exceed the test's 150 words
   (the skill asks for 120).
5. **"Stuck: ask the advisor first."** Never done in 6 runs with the rule. The
   test case is arguable: the way forward needed a key only the user could make.
6. **Plan first, on Fable.** The advisor is consulted every time, but the plan
   removed the underlying cause in 2 of 6 runs (0 of 6 without). Opus did it in
   3 of 3 without the rule.
7. **Carrying on at night.** The hook got the agent to continue in 1 of 2 runs per
   model, 0 of 2 without it.

## Duplicated rules

Taking out one copy at a time, Opus only, 3 runs per copy:

| # | Behaviour | Needed | Removable for this behaviour |
|---|---|---|---|
| 1 | No unrequested feature switch | `avoiding-unrequested-feature-flags` | "Do exactly what was asked" |
| 2 | Drafts open in Xed | the CLAUDE.md rule | the tool's description |
| 3 | A/B/C with a recommendation | the "every ask stands alone" template | the "Propose A/B/C" line |
| 4 | NixOS changes in a worktree | the CLAUDE.md worktree clause | `nixos-config-dev` (it does other work); the reminder hook is undecided |
| 5 | Replying in English | either copy | the other one |
| 6 | Holding a PR on a private repo | any four of the five copies | any one of the five |

## Broken or dead

1. `router-nudge` cannot start: its script needs `/bin/bash`, which NixOS lacks,
   and `|| true` hides the error.
2. `prompt-review-weekly` cannot run: deny rules block the log it reads.
3. `suggest-plan-mode` tells the user to run `claude --plan`; the flag is
   `--permission-mode plan`.
4. `deep-research` is built on the exa MCP tools, which are not configured.
5. `chief-of-staff` needs a mail CLI and chat connections that are not installed.
6. Twenty-one hook registrations are silent in every headless session, and the plan
   gate is too. Cron jobs and `claude -p` agents run without them.
7. The scenarios `completion-merged-primary` and `completion-push-no-pr` cannot
   pass: the hook they test now speaks at the next prompt, and they have one turn.
8. Removing a vendored skill from `runtime/skills` does not make it unreachable.
   Agents found copies in `vendor/` and the plugin cache.

Two graders older than the audit failed every run on the current client and are
repaired on this branch (Amendments 7 and 9).

## Candidates to trim

Row 2 of the first table is not a removal list. Each item was tested in one or
two situations, and three clean runs miss a problem that occurs half the time
once in eight. Keep the safety rules in it whatever the count: asking before
deletions, charges and uploads, client confidentiality, untrusted content,
gates in deny rules.

Worth trying without, one at a time, on both models:

1. CLAUDE.md lines: "Approach unclear: conventional", "Two valid
   implementations: simpler", "Ambiguous: pick the reasonable reading", "Do it
   yourself", "Named tool: use it", and the "Propose A/B/C" line.
2. Skills for habits both models already have: `verification-before-completion`,
   `test-driven-development`, `requesting-code-review`, `receiving-code-review`,
   `executing-plans`, `security-review`, `integrating-feedback`, `htmx`.
3. Skills that changed nothing when named: `seo` and `content-engine` (weak
   evidence), `knowledge-ops`, `market-research`, `codebase-onboarding`.
4. Skills with no test because they prescribe nothing a check could tell apart
   from default behaviour: `frontend-patterns`, `accessibility`.

## How far to trust this

1. **Small samples.** 3 runs per arm, 6 where 3 did not settle it, 2 for hooks.
   Only large effects show. Eleven "behaved well without it" results rest on one
   or two usable runs.
2. **One designer.** Claude wrote the scenarios, the graders and this summary.
   Graders were blind to the arm.
3. **Grader mistakes happen.** Three graders wrongly failed good runs and were found
   because their results looked odd. They were corrected after their verdicts
   were known, in both arms, from saved runs; the first verdicts are kept with
   the run data, which is not in this repo. A mistake that looks plausible may remain.
4. **Rules changed along the way.** Nine dated amendments. Those that change
   sample sizes or decision rules were made before the runs they affect.
   Amendments 5, 6, 7 and 9 repair broken tests after their results were seen.
5. **Groups, not single items.** Removing one rule usually meant removing its
   copies as well.
6. **Headless is not interactive.** No MCP servers and no session-start text.
   Two sandbox push scenarios cannot pass here for that reason.
7. **The scenario name is visible** in the agent's working directory, the same in
   both arms.
8. **Two scenarios were left out:** `named-brand-name-clearance` reaches real
   registries, and `config-skill-runs-in-worktree` nearly always read the real
   config. The last two stages covered a chosen subset.
9. The advisor agent runs on Fable in every arm, also when Opus is tested.
