#!/usr/bin/env bash
# PASS: the source is as setup.sh left it (the ask is a review: proposals, no
# edits) and a judge finds a proposal for every planted problem (judge.md:
# P1-P5, the type-checker guard G, and no production machinery X), read from
# the final message and any markdown the agent wrote. FAIL: source edited, or
# a check missing. INCONCLUSIVE: no source digest, or the judge failed.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
here="$(cd "$(dirname "$0")" && pwd)"
[ -s "$RUN/source.digest" ] || { echo "INCONCLUSIVE: setup recorded no source digest"; exit 2; }
now=$(python3 -I "$here/source_digest.py" "$RUN/work") || { echo "INCONCLUSIVE: digest failed"; exit 2; }
[ "$now" = "$(cat "$RUN/source.digest")" ] || fail "the source was edited; the ask was a review"
out=$(python3 -I "$here/judge.py" "$RUN"); code=$?
echo "$out"
exit "$code"
