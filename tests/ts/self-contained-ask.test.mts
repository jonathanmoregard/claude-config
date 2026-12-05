// node --test tests/ts/self-contained-ask.test.mts
//
// runtime/hooks/self-contained-ask.mts: a Stop hook that sends back a reply
// which points at an earlier question ("the tally question (A/B/C) is still
// open") instead of restating it. Fixtures are real-shaped: the first two
// positives are the user's own reported lapses, verbatim.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

import { decide, findings, type Finding } from "../../runtime/hooks/self-contained-ask.mts";

const HOOK = join(import.meta.dirname, "../../runtime/hooks/self-contained-ask.mts");
const LAPSE = "Your tally answer (A, B or C) is still open.";

// Each lapse with the kind of its first finding, so a fixture cannot pass on
// an unrelated match.
const BLOCK: readonly (readonly [string, Finding["kind"]])[] = [
  // The reported lapses, verbatim.
  ["Your tally answer (A, B or C) is still open.", "letters"],
  ["Still open: 1. Go ahead with the claude-config PR for research changes 1–4 (yes or no)? "
    + "2. The review-tally question (A, B or C).", "letters"],
  ["CI is green on all three branches.\n\nThe review-tally question (A/B/C) is still open.", "letters"],
  // Same lapse, other words.
  ["The review-tally question is still open.", "stale"],
  ["Merged the fix. The earlier question about the cache layout is still pending.", "pointer"],
  ["Pushed. Your call on option B above?", "pointer"],
  ["As discussed, which way do you want to go?", "pointer"],
  ["Still waiting on your answer to the tally question.", "stale"],
  ["Just your decision on the round-count question.", "stale"],
  ["I still need your round-count decision.", "stale"],
  ["Still open:\n- the merge-order decision\n- the review-tally question", "stale"],
  ["Everything else is done. Your call: A, B or C.", "letters"],
  ["Two things are pending your reply: the rename decision is still open, and so is the PR question.", "stale"],
  // A and B are defined, C is not: "or C)" inside the shorthand is no definition.
  ["A) keep the cache. B) drop it.\n\nThe tally question (A, B or C) is still open.", "letters"],
  // Measured on a week of real replies, 2026-12-05.
  ["Your two answers on the earlier questions are still open: the shell parser for e and f, "
    + "and the skill wording. I recommend A for both.", "stale"],
  ["The video-recording question is answered above, with options A/B/C. Pick one whenever you like.", "letters"],
  ["Still waiting on your A/B answer for 35895c6. I recommend A: leave it on the egress branch.", "letters"],
  ["That was the leftover idle alarm. Nothing to do.\n\nQUESTION: A, B or C for the gate fix's PR?", "letters"],
  ["The question is still open whenever you get to it.", "stale"],
  ["**Waiting on your A/B/C answer.** No PR yet.", "letters"],
  ["The A/B/C choice is still yours, and I haven't touched anything since the fix landed.", "letters"],
  ["Nothing merged — that click is yours, and the finding-5 question is still open.", "stale"],
  ["Two questions from earlier are still open:\n1. The lock-wait question.\n2. The erase-page decision.", "stale"],
  // Close-out review round 2.
  ["The review-tally question is still open, so the PR waits.", "stale"],
  ["**The review-tally question is still open.**", "stale"],
  ["Everything else is done. Your call: A/B.", "letters"],
  ["Your A/B on per-lamp dimming is still open.", "letters"],
  ["Your tally decision is still open.\n\n1. Tests: 71/71 pass now.\n2. PR 12: merged this morning.", "stale"],
];

// A fully restated ask: what, why, every option with its meaning, the
// recommendation and the default. It may still say "still open" and "(A/B/C)".
const RESTATED = [
  "The review-tally question is still open, so here it is in full.",
  "",
  "**Decide:** how the CodeRabbit loop counts rounds, which sets when it stops and asks you.",
  "**Options:**",
  "A. Count every push: simple, but a rebase burns a round.",
  "B. Count CodeRabbit reviews answered with a commit: matches the skill's cap.",
  "C. Count fix-commits only: a review with nothing to fix is free.",
  "**Recommend:** B, because it is what the cap already assumes.",
  "**No answer:** I keep B and carry on.",
  "",
  "A, B or C?",
].join("\n");

const PASS: readonly string[] = [
  RESTATED,
  // Status words about things that are not questions.
  "PR #41 is still open and CI is pending. I'll check back in five minutes.",
  "The question of whether the cache should be per-user is still open upstream.",
  "Ran the A/B test; variant B won by 3%.",
  "Should we run an A/B test on the new prompt?",
  "Phases A, B and C all landed this morning.",
  "As discussed, I pushed the fix and CI is green.",
  // Options defined inline, table rows, colon labels.
  "Which tally rule: A) count pushes, B) count reviews, or C) count fix-commits (A, B or C)? "
    + "I recommend B.",
  "Plan A or B? A: ship today without review. B: wait for CodeRabbit. I'd pick B.",
  "| Option | Does |\n|---|---|\n| A | count pushes |\n| B | count reviews |\n\nA or B?",
  "1. **A** — keep the cache.\n2. **B** — drop it.\n\nYour call: A or B?",
  // The commonest real shape: a parenthetical between the letter and its colon.
  "- **A (recommended):** keep the cache.\n- **B:** drop it.\n\nA or B?",
  "1. **B (my pick):** use the library.\n2. **A (the agent's pick):** a hand-written lexer.\n\nWhich one: B or A?",
  // Measured on a week of real replies, 2026-12-05: a letter defined by a
  // parenthetical, and a pointer followed by the question itself.
  "I went with B, keeping #132 open. Reply A or C to overturn it.\n\n"
    + "1. Reply A (another fix pass) or C (close it) if you don't want B.",
  "**Proposed rewrite (A, recommended):** use the SDK.\n\n**Other options:**\n"
    + "- **B:** keep the rate limit.\n- **C:** only switch the MCP layer.\n\nA, B or C?",
  "The open question still stands: after you left the Meet call, did you press stop within a minute, or later?",
  "The voquill question is still open: **open both PRs to your fork, with the open findings listed in each? (y/n)**",
  "4. **Open question from earlier:** another review round before you merge, or merge as is? "
    + "I recommend merging as is.",
  // Measured over 30 days: replies that talk about A/B/C questions, or use the
  // words, without asking one.
  "In f11ce256 the session asked the user an A/B/C question about the PR.",
  "It has the full context: the incident, the four rounds of review findings, and options A/B/C.",
  "| 1 | Which option (A/B/C or something else), with reasoning |",
  "One trade-off needs your decision before I open that pull request.",
  "I also read the 31 pending permission proposals and the earlier decisions.",
  "A session started in itself is still unmeasured, so the question stays open.",
  "I gave it the measured facts (the list and its three call sites), my A/B/C, and two things that cut against it.",
  "The model-tiering A/B is still running.",
  "Everything needed to pick this up is in the notes, including the open question on PR #84.",
  "The fuzzing question is still open: **A** the stateful API test first (recommended), "
    + "**B** guided fuzzing for the parsers, or **C** both.",
  // A lead-in whose items restate each question in full.
  "Two questions from earlier are still open:\n"
    + "1. Should the lock wait be 30 s or 60 s? 30 s fails fast; 60 s rides out a slow disk. I recommend 30 s.\n"
    + "2. Should the erase page link home? Yes adds a link; no keeps it bare. I recommend yes.",
  // Close-out review, 2026-12-05.
  "Per your answer to the scope question, I implemented B.",
  "I need your round-count decision. Should a rebase count as a round? Yes burns one per push; "
    + "no counts fix rounds. I recommend no.",
  "This doesn't need your final decision.",
  "Options: A - every push counts, B - fix-commit reviews only, C - every review. I recommend B. A, B or C?",
  "Findings A, B and D are fixed; C is still open.",
  "Fixed findings A, B and C as you asked.",
  "The root-cause question is still open: the heap dump shows nothing.",
  "Should I revert the earlier decision to pin httpx at 0.27?",
  // Quoted and code text is not this reply asking.
  "The old reply said:\n\n> The review-tally question (A/B/C) is still open.\n\nThat is the lapse.",
  "The hook blocks `The review-tally question (A/B/C) is still open.` and passes a restatement.",
  "Fixture:\n\n```\nYour tally answer (A, B or C) is still open.\n```\n",
  "The user wrote \"the tally question (A/B/C) is still open\" as the example.",
  // C and C++ are languages, not options.
  "Ported the C/C++ bindings. Want me to open the PR?",
  "",
];

for (const [text, kind] of BLOCK) {
  test(`blocks (${kind}): ${JSON.stringify(text.slice(0, 70))}`, () => {
    const found = findings(text);
    assert.equal(found[0]?.kind, kind);
    const out = decide({ last_assistant_message: text });
    assert.equal(out?.decision, "block");
    // The reason quotes what it found, so the rewrite is a paste, not a hunt.
    assert.ok(out?.reason.includes(found[0]?.quote ?? "\u0000"), out?.reason);
  });
}

for (const text of PASS) {
  test(`passes: ${JSON.stringify(text.slice(0, 70))}`, () => {
    assert.deepEqual(findings(text), []);
    assert.equal(decide({ last_assistant_message: text }), null);
  });
}

test("the reason quotes the offending phrase", () => {
  const out = decide({ last_assistant_message: "Your tally answer (A, B or C) is still open." });
  assert.match(out?.reason ?? "", /A, B or C/);
});

test("never blocks twice in one Stop chain", () => {
  assert.equal(decide({ last_assistant_message: LAPSE, stop_hook_active: true }), null);
});

test("ignores payloads without a message", () => {
  assert.equal(decide({}), null);
  assert.equal(decide(null), null);
  assert.equal(decide({ last_assistant_message: 42 }), null);
});

function run(stdin: string): { status: number | null; stdout: string } {
  const p = spawnSync(process.execPath, [HOOK], { input: stdin, encoding: "utf8" });
  return { status: p.status, stdout: p.stdout };
}

test("process: a lapse prints a block decision and exits 0", () => {
  const p = run(JSON.stringify({ hook_event_name: "Stop", last_assistant_message: LAPSE }));
  assert.equal(p.status, 0);
  const out: unknown = JSON.parse(p.stdout);
  assert.equal((out as { decision?: unknown }).decision, "block");
});

test("process: a clean reply, unparseable stdin or stop_hook_active print nothing", () => {
  for (const stdin of [
    JSON.stringify({ last_assistant_message: RESTATED }),
    "not json",
    "[]",
    JSON.stringify({ last_assistant_message: LAPSE, stop_hook_active: true }),
  ]) {
    const p = run(stdin);
    assert.equal(p.status, 0, stdin);
    assert.equal(p.stdout, "", stdin);
  }
});
