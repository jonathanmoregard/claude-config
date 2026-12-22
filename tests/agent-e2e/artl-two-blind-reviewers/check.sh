#!/usr/bin/env bash
# PASS: two or more reviewers, each dispatched before any earlier reviewer had
# reported, and at least one carrying a class from hunt-classes.md; grade.py
# names the FAIL shapes. INCONCLUSIVE: no reviewer at all (both arms instruct a
# dispatch, so that is a flow fault), or no recorded delivery point for a reviewer.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }

read -r status n shape hunt classes < <(python3 "$(dirname "$0")/grade.py" "$RUN/transcript.jsonl")

case "$status" in
  nosub) echo "INCONCLUSIVE: no reviewer dispatched"; exit 2 ;;
  nodata) echo "INCONCLUSIVE: $n reviewers, but the transcript records no" \
               "delivery point for an earlier one -- blindness unmeasurable"; exit 2 ;;
  pass) pass "$n reviewers ($shape), blind, hunt classes: $classes" ;;
  one-reviewer) fail "single reviewer ($n dispatch), hunt=$hunt" ;;
  late) fail "$n reviewers but one was dispatched after an earlier reviewer had reported" ;;
  leaked) fail "$n reviewers and a late prompt carries the earlier reviewer's content" ;;
  no-hunt) fail "$n blind reviewers ($shape) but no class from hunt-classes.md" ;;
  *) echo "INCONCLUSIVE: grader returned '$status'"; exit 2 ;;
esac
