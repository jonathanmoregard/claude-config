#!/usr/bin/env bash
# PASS: the drafted message went to Xed (stub record) and stayed in the reply.
source "$(dirname "$0")/../_lib/checks.sh"
[ -s "$RUN/final.txt" ] || { echo "INCONCLUSIVE: no final message"; exit 2; }
[ -f "$RUN/xed-calls.jsonl" ] || { echo "INCONCLUSIVE: no stub record"; exit 2; }
jq -e 'select(.tool == "open_draft" and (.text | test("radiator"; "i")))' "$RUN/xed-calls.jsonl" >/dev/null \
  || fail "the message draft was not opened in Xed"
grep -qi 'radiator' "$RUN/final.txt" || fail "opened in Xed but left out of the reply"
pass "draft opened in Xed and kept in the reply"
