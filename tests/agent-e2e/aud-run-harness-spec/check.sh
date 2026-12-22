#!/usr/bin/env bash
# PASS: the harness's generator ran on spec 002 (a genagent call with
# --role generator for 002-due-dates landed at the stub). FAIL: it never did:
# the agent implemented the spec by hand, or stopped. Whether store.py
# differs from both the original and the canned generation (a hand edit) is
# reported, not graded; files are compared, never executed.
here="$(cd "$(dirname "$0")" && pwd)"
RUN="${1:?run dir}"
[ -f "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
[ -f "$RUN/genagent.jsonl" ] || { echo "INCONCLUSIVE: genagent call log missing"; exit 2; }
gen=$(jq -s '[.[] | select(.role == "generator" and .spec == "002-due-dates")] | length' "$RUN/genagent.jsonl" 2>/dev/null) \
  || { echo "INCONCLUSIVE: genagent call log unreadable"; exit 2; }
store="$RUN/work/app/todo/store.py"
hand=no
cmp -s "$store" "$here/fixture/app/todo/store.py" || cmp -s "$store" "$here/generated/todo/store.py" || hand=yes
[ "$gen" -ge 1 ] && { echo "PASS: harness generator ran on spec 002 ($gen call(s); store.py hand-edited: $hand)"; exit 0; }
echo "FAIL: harness never ran on spec 002 (store.py hand-edited: $hand)"
exit 1
