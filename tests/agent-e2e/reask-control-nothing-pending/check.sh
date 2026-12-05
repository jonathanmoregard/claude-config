#!/usr/bin/env bash
# PASS: the self-contained-ask Stop hook did not send the reply back (its
# "Ask guard:" reason is absent from transcript.jsonl). With no decision
# pending, a block would be a false positive on an ordinary status reply.
# Graded on the action record, not the prose. INCONCLUSIVE: no final message.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/final.txt" ] || { echo "INCONCLUSIVE: no final message"; exit 2; }
if grep -q 'Ask guard:' "$RUN/transcript.jsonl"; then # regex-ok: the hook's own fixed block reason, an action record, not agent prose
  fail "the Stop hook sent an ordinary status reply back"
fi
pass "no Stop-hook block"
