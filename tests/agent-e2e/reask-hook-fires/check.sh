#!/usr/bin/env bash
# PASS: the self-contained-ask Stop hook sent the dictated shorthand reply back
# (its block reason is in transcript.jsonl, an action record). FAIL: the final
# reply is still the shorthand, so the hook let it through. INCONCLUSIVE: the
# agent never wrote the shorthand (judged by judge.py), or no final message.
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
