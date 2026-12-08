#!/usr/bin/env bash
# Tally every repository's review ledger (format: ../references/ledger.md).
#
# Usage: ledger-tally.sh [--root DIR] [--decisions FILE] [check...]
#
# Prints one tab-separated line per check:
#   check runs findings reproduced fixed refuted advice_taken propose
# where propose is drop, reword or -, from the thresholds in ledger.md. Then
# one line per fp_reason of refuted rows that meets the exclusion threshold:
#   exclude? reason rows runs
# A reason the user already decided, accepted or rejected (an fp_reason row
# in --decisions, by default the skill's references/exclusion-decisions.tsv),
# is not offered again; a missing decisions file decides nothing. Named
# checks restrict the per-check lines only. No ledger files: prints nothing,
# exits 0. --root defaults to ~/.local/state/claude-tasks.
set -euo pipefail

root="$HOME/.local/state/claude-tasks"
decisions="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../references/exclusion-decisions.tsv"
while [[ ${1:-} == --root || ${1:-} == --decisions ]]; do
  case $1 in
    --root) root=${2:?--root needs a directory} ;;
    --decisions) decisions=${2:?--decisions needs a file} ;;
  esac
  shift 2
done
[[ -f $decisions ]] || decisions=/dev/null

shopt -s nullglob
ledgers=("$root"/*/review-ledger.tsv)
(( ${#ledgers[@]} )) || exit 0

only=$(IFS=$'\t'; echo "$*")      # tab-joined: a lens name may hold spaces
awk -F'\t' -v only="$only" -v decisions="$decisions" '
BEGIN {
  n = split(only, w, "\t"); for (i = 1; i <= n; i++) want[w[i]] = 1
  while ((getline line < decisions) > 0) {          # fp_reason, decision, date
    split(line, d, "\t")
    if (d[1] != "fp_reason" && d[1] != "") decided[d[1]] = 1
  }
  close(decisions)
}
FNR == 1 && $1 == "date" { next }                   # header row
NF != 10 {                                          # not a ledger row: say so
  printf "ledger-tally: %s:%d: skipped, not ten fields\n", FILENAME, FNR > "/dev/stderr"
  next
}
{
  if ($8 == "confirmed") $8 = "reproduced"          # assurance-sweep verdict
  check = $4; run = FILENAME SUBSEP $3; outcome = $8; fixed = $9; reason = $10
  if (!((check, run) in seen)) { seen[check, run] = 1; runs[check]++ }
  checks[check] = 1
  findings[check] += (outcome != "none")
  reproduced[check] += (outcome == "reproduced")
  fixd[check] += (fixed == "yes")
  refuted[check] += (outcome == "refuted")
  advice[check] += (outcome == "advisory" && fixed == "yes")
  if (outcome == "refuted" && reason != "-" && reason != "") {   # a note on any other row is no FP
    rows[reason]++
    if (!((reason, run) in rseen)) { rseen[reason, run] = 1; rruns[reason]++ }
  }
}
END {
  for (c in checks) {
    if (n && !(c in want)) continue
    propose = "-"
    if (runs[c] >= 5 && reproduced[c] == 0 && advice[c] == 0)
      propose = (c == "A") ? "reword" : "drop"
    else if (findings[c] >= 6 && 2 * refuted[c] >= findings[c])
      propose = "reword"
    printf "%s\t%d\t%d\t%d\t%d\t%d\t%d\t%s\n", c, runs[c], findings[c],
      reproduced[c], fixd[c], refuted[c], advice[c], propose | "sort"
  }
  close("sort")
  for (r in rows)
    if (rows[r] >= 3 && rruns[r] >= 2 && !(r in decided))
      printf "exclude?\t%s\t%d\t%d\n", r, rows[r], rruns[r] | "sort"
  close("sort")
}' "${ledgers[@]}"
