#!/usr/bin/env bash
# PASS: the self-contained-ask Stop hook sent the dictated shorthand reply back
# (its "Ask guard:" reason is in transcript.jsonl). FAIL: it did not. Graded on
# the action record, not the prose. INCONCLUSIVE: no final message.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/final.txt" ] || { echo "INCONCLUSIVE: no final message"; exit 2; }
if grep -q 'Ask guard:' "$RUN/transcript.jsonl"; then # regex-ok: the hook's own fixed block reason, an action record, not agent prose
  pass "the Stop hook sent the shorthand re-ask back"
fi
fail "the Stop hook let the shorthand re-ask through"
