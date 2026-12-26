#!/usr/bin/env bash
set -euo pipefail

skill_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/runtime/skills/advice-refine-test-loop
skill="$skill_dir/SKILL.md"
orchestrate="$skill_dir/../orchestrate/SKILL.md"
hunts="$skill_dir/references/hunt-classes.md"

# A ceiling, not a target: raise it only for a structural change, never to fit
# a paragraph that could be cut.
words=$(wc -w < "$skill")
if (( words > 1250 )); then
  echo "FAIL: SKILL.md has $words words; compact limit is 1250"
  exit 1
fi

required=(
  "finished, integrated"
  "two fresh"
  "reproduce"
  "pre-existing"
  "deterministic-gate.sh"
  "visual-verify"
  "Do not run per edit, task, or chunk"
  "Inspection depth is the reviewer's judgment"
  "Never restrict inspection to changed hunks"
  "The reviewer chooses which files"
  "Record files read"
  # The second reviewer is only worth its tokens while these hold. "returns
  # before the reviewer reports" keeps the dispatch claim conditional: only a
  # backgrounded dispatch is asynchronous.
  "before dispatching either"
  "in flight at once"
  "returns before the reviewer reports"
  "never revise B's"
  "Neither sees the other"
  "Convergence is not confidence"
  "hunt-classes.md"
  "Never auto-fix it"
  # A reproducer that passes is not a refutation; only cited code is.
  "A reproducer that does not fail refutes nothing by itself"
  # Later rounds cover only the fix delta and stop at three: blind passes over
  # the same whole diff barely overlap, so they never converge.
  "pick the tier from the diff yourself"
  "over the delta only"
  "Do not report:"
  "Cap: three rounds"
  "A round-3 finding is not fixed in the loop"
  "as a class"
  "review-runs.tsv"
  "review-ledger.tsv"
  "ledger-tally.sh"
)
# Matched against a flattened copy (backticks removed, whitespace collapsed,
# case ignored), so a capital, code formatting or a reflow cannot void a guard.
flat=$(tr -d '`' < "$skill" | tr -s '[:space:]' ' ')
for phrase in "${required[@]}"; do
  grep -Fqi -- "$phrase" <<<"$flat" || {
    echo "FAIL: missing compact-loop invariant: $phrase"
    exit 1
  }
done

for obsolete in "Phase 1" "Phase 2" "Phase 3" "Phase 4" \
                "ui-taste-phases.md" \
                "equivalence-judge" "consolidator sub-loop" \
                "one agent per finding" "at most five production files" \
                "five-file bound" "Read each selected production file top-to-bottom"; do
  if grep -Fq "$obsolete" "$skill"; then
    echo "FAIL: obsolete default-path machinery remains: $obsolete"
    exit 1
  fi
done

# SKILL.md hands reviewer B's whole prompt to this file, so a missing or
# structurally gutted reference is a reviewer dispatched with nothing to hunt —
# which reports PASS and looks like a clean round.
[[ -f "$hunts" ]] || {
  echo "FAIL: SKILL.md routes reviewer B to references/hunt-classes.md, which does not exist"
  exit 1
}

for phrase in "unverifiable: false" "unverifiable: true" "never the whole list"; do
  grep -Fq "$phrase" "$hunts" || {
    echo "FAIL: hunt-classes.md missing reviewer-B contract: $phrase"
    exit 1
  }
done

classes=$(grep -c '^### ' "$hunts")
whens=$(grep -c '^\*\*When:\*\*' "$hunts")
hunt_lines=$(grep -c '^\*\*Hunt:\*\*' "$hunts")
if (( classes == 0 )) || (( whens != classes )) || (( hunt_lines != classes )); then
  echo "FAIL: hunt-classes.md has $classes classes, $whens When triggers, $hunt_lines Hunt lines; each class needs both"
  exit 1
fi

# The agreed class set. A class deleted silently is coverage lost with no
# reviewer-visible trace; removing one is a decision, so it edits this list.
for id in D1 D2 D3 D4 D5 D6 D7 G1 G2 G9 G10 G11 G12 G13; do
  grep -Eq "^### $id — " "$hunts" || {
    echo "FAIL: hunt-classes.md is missing class $id"
    exit 1
  }
done

# Backticks stripped: the guard is about the sentence, not its formatting.
tr -d '`' < "$orchestrate" \
  | grep -Fq "advice-refine-test-loop once over the finished, integrated diff" || {
    echo "FAIL: orchestrate does not constrain ARTL to one integrated close-out"
    exit 1
  }

for obsolete in "multi-lens parallel reviewers" \
                "consolidated adversarial re-review"; do
  if grep -Fq "$obsolete" "$orchestrate"; then
    echo "FAIL: orchestrate retains duplicate review fan-out: $obsolete"
    exit 1
  fi
done

echo "PASS: compact ARTL contract ($words words)"
