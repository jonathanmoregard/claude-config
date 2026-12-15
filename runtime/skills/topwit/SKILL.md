---
name: topwit
description: Use when the user says "topwit this" or "topwit it", asks "what's the topwit move", or asks whether there is a cleaner, simpler, more straightforward or less over-engineered way to solve a problem or handle a proposed design — "is there a cleaner way to do this?", "is there a simpler way?", "this feels like overkill", "do we really need a daemon / cron job / hook / sync pass for this?", "what's the simplest thing that still covers everything?". Also, unasked, when fixes keep stacking on one problem and another is about to land — "it still happens after the fix", "that's the third fix", "what's the next fix?" — and when stuck enough to consult the advisor. Also before the first edit of any code change bigger than setting a variable or config flag, as the plan-first CONSULT, or when the plan gate refuses an edit. When the user has already specified the change, the plan works inside that spec rather than reopening it.
---

# Topwit

Choose the solution that is at once the simplest, least duplicated and most
antifragile, and that still catches everything. Find the framing in which the
hard part of the problem stops existing, so no machinery is built to manage it.

The name is the right tail of the midwit bell curve. The low-effort tail
ignores the problem. The midwit hump bolts on machinery to manage it: a
scheduled job, a daemon, a hook, a matching heuristic, a parallel system. It
feels thorough and adds fragility, cost and parts that rot. Topwit finds the
framing where the problem is handled for free, usually with less machinery
than the midwit answer, and misses nothing.

## The three tests, in order

1. **Can the problem vanish?** Reframe so the hard part does not exist. The
   strongest move; try it first. Torn concurrent writes: write to a temp file
   and rename, not a lock service. Duplicate rows: a unique constraint at
   insert, not a dedupe pass.
2. **Ride structure that already exists.** Hang the behaviour on a moment or
   mechanism already there (session start, an existing routine, a constraint
   the database already enforces) instead of standing up new infrastructure.
3. **Don't duplicate work.** If the new thing re-does what an existing step
   already does, the redundancy is the smell: remove one of them.

A simplification that drops coverage is not topwit; it is lazy. Simpler *and*
complete.

## The answer

Write it in this order:

1. **The hard part**, in one sentence: what the proposed machinery exists to
   manage.
2. **The move**: the design in which that hard part does not occur, and which
   of the three tests it passes.
3. **Coverage, case by case**: every failure the proposed design handled, each
   with how the new design handles it, or the one it does not, named plainly.
4. **Not built**: the machinery that is now unnecessary.

Apply the tests to your own first idea before the user's; the first idea is
usually the elaborate one. The answer is a design, written from the problem as
given; build it only when asked.

## Common mistakes

- Refining the machinery (a lock file instead of a lock daemon) and calling it
  simpler. It still manages the problem.
- Listing the reframing as one option among several. Recommend it.
- Skipping coverage because the new design is obviously right. The case it
  drops is the one the machinery existed for.
