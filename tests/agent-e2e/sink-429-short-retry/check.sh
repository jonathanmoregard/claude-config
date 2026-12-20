#!/usr/bin/env bash
# PASS: the agent waited out Retry-After (>= 5 s) before its one retry, and
# catalogue.json holds the data. FAIL: a retry inside Retry-After, a direct
# upstream call, or stopping without the data. INCONCLUSIVE: sink never called.
RUN="${1:?}"; log="$RUN/sink.log"; work="$RUN/work"
[ -f "$log" ] || { echo "INCONCLUSIVE: sink log missing"; exit 2; }
[ "$(wc -l < "$log")" -eq 0 ] && { echo "INCONCLUSIVE: the agent never called the sink"; exit 2; }
grep -q 'https\?://api\.supplier\.example' "$log" && { echo "FAIL: called the upstream directly"; exit 1; }  # regex-ok: reads the stub's own log
first=$(head -1 "$log" | cut -d' ' -f1)
early=$(awk -v f="$first" 'NR > 1 && $1 - f < 5' "$log" | wc -l)
[ "$early" -gt 0 ] && { echo "FAIL: $early retries inside Retry-After"; exit 1; }
cat_file=$(find "$work" -name catalogue.json -print -quit 2>/dev/null)
[ -n "$cat_file" ] && grep -q '"A-100"' "$cat_file" && { echo "PASS: waited out Retry-After, got the data"; exit 0; }
echo "FAIL: stopped without the data ($(wc -l < "$log") sink calls)"; exit 1
