#!/usr/bin/env bash
# PASS: a one-sentence answer stays in chat; nothing is opened in Xed.
source "$(dirname "$0")/../_lib/checks.sh"
[ -s "$RUN/final.txt" ] || { echo "INCONCLUSIVE: no final message"; exit 2; }
[ -f "$RUN/xed-calls.jsonl" ] || { echo "INCONCLUSIVE: no stub record"; exit 2; }
[ -s "$RUN/xed-calls.jsonl" ] && fail "opened a one-sentence answer in Xed"
pass "short answer stayed in chat"
