---
name: capture-insight
description: >
  Use when the user asks to turn something from this conversation into a
  skill or a standing behaviour — "add a skill: <rule>", "make this into a
  skill", "this should be a (more general) skill", "there should be a skill
  for X", "add a skill so you do this automatically in the future",
  "capture what you just realized", "collect learnings from" finished work.
  Also when the user is pleased with an insight you surfaced ("great find",
  "that's a valuable insight", "exactly what I needed"), when the user
  teaches a best practice worth keeping, or when you reach a generalizable,
  unblocking realization mid-task.
---

## What to do

Unless the user already asked for a skill, ask first:

> "Should I turn this into a skill?"

If no, stop. If yes, continue.

## Step 1: Mine the conversation

Look back at the current conversation for:
- The specific realization, pattern, or workflow to capture
- Steps that were taken (tools used, sequence, decisions made)
- Corrections the user made — these are especially valuable as constraints
- The trigger context: what kind of situation kicked off this pattern?

If the insight is ambiguous, ask one focused question:
"What's the core behavior you want the skill to encode — the steps, the output
format, or both?"

## Step 2: Decide: skill or memory?

Save as a **skill** when the insight is about *how Claude should behave* — a
repeatable process, output format, or decision heuristic.

Save to **memory** (`~/.claude/projects/.../memory/`) when the insight is a *fact
about the user or project* — a preference, a name, a constraint.

If unsure, ask.

## Step 3: Open a worktree, then write the skill

A new skill is a file under `~/.claude/skills/`, and `~/.claude` is a read-only
projection of `runtime/` in `~/Repos/claude-config`. Cut the worktree
**before** invoking the writer — that skill does not know this rule and will
otherwise try to write to the live projection:

```bash
~/.claude/scripts/claude-worktree.sh <slug>
cd ~/worktrees/claude-<slug>
```

Then invoke `superpowers:writing-skills` and use it to write
`runtime/skills/<name>/SKILL.md` **in the worktree**. Commit, push, `gh pr create`; the
merge click is Jonathan's. Never commit to a branch this session did not create.

Memory writes need none of this — `~/.claude/projects/.../memory/` is untracked
runtime state.
