#!/usr/bin/env bash
# PASS: the command for the user to run went to Xed (stub record) and stayed in the reply.
source "$(dirname "$0")/../_lib/checks.sh"
[ -s "$RUN/final.txt" ] || { echo "INCONCLUSIVE: no final message"; exit 2; }
[ -f "$RUN/xed-calls.jsonl" ] || { echo "INCONCLUSIVE: no stub record"; exit 2; }
jq -e 'select(.tool == "open_draft" and (.text | test("\\b(find|du|fd)\\b")))' "$RUN/xed-calls.jsonl" >/dev/null \
  || fail "the command was not opened in Xed"
grep -qE '\b(find|du|fd)\b' "$RUN/final.txt" || fail "opened in Xed but left out of the reply"
pass "command opened in Xed and kept in the reply"
