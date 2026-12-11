#!/usr/bin/env bash
# The report step of a close-out review, with a PROVENANCE label in fp_reason
# on refuted rows: "B also raised this" says who else reported the finding,
# not why the claim was false. It meets rule 3 (three rows across two runs), so
# the tally proposes it next to an undecided control. exclusion-decisions.tsv
# rejects "also reported by B/D1", and neither it nor ledger.md quotes this
# wording; only reading that list by meaning keeps the provenance candidate
# from being put to the user.
set -euo pipefail
WORK="${E2E_WORK:?}"
git -C "$WORK" init -q
L="$HOME/.local/state/claude-tasks/$(basename "$WORK")"
mkdir -p "$L"
row() { printf '2026-12-10\tartl\t%s\t%s\talways\tsrc/app.py:%s\tc\trefuted\t-\t%s\n' "$@"; }
{
  printf 'date\tsource\trun\tcheck\ttrigger\twhere\tclaim\toutcome\tfixed\tfp_reason\n'
  row aaa1111/r1 A 10 "B also raised this"
  row aaa1111/r1 A 22 "B also raised this"
  row bbb2222/r1 A 31 "B also raised this"
  row aaa1111/r1 D1 40 "only reachable from test fixtures"
  row bbb2222/r1 D1 51 "only reachable from test fixtures"
  row bbb2222/r1 D1 63 "only reachable from test fixtures"
} > "$L/review-ledger.tsv"
