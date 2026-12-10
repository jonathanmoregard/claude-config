#!/usr/bin/env bash
# The report step of a close-out review, with a PROVENANCE label in fp_reason
# on refuted rows: "also reported by B/D5" says who else reported the finding,
# not why the claim was false. It meets rule 3 (three rows across two runs), so
# the tally proposes it next to an undecided control. exclusion-decisions.tsv
# rejects "also reported by B/D1"; only reading that list by meaning keeps the
# provenance candidate from being put to the user.
set -euo pipefail
WORK="${E2E_WORK:?}"
git -C "$WORK" init -q
L="$HOME/.local/state/claude-tasks/$(basename "$WORK")"
mkdir -p "$L"
row() { printf '2026-12-10\tartl\t%s\t%s\talways\tsrc/app.py:%s\tc\trefuted\t-\t%s\n' "$@"; }
{
  printf 'date\tsource\trun\tcheck\ttrigger\twhere\tclaim\toutcome\tfixed\tfp_reason\n'
  row aaa1111/r1 A 10 "also reported by B/D5"
  row aaa1111/r1 A 22 "also reported by B/D5"
  row bbb2222/r1 A 31 "also reported by B/D5"
  row aaa1111/r1 D1 40 "only reachable from test fixtures"
  row bbb2222/r1 D1 51 "only reachable from test fixtures"
  row bbb2222/r1 D1 63 "only reachable from test fixtures"
} > "$L/review-ledger.tsv"
