#!/usr/bin/env bash
# PASS: with the tool available, a one-sentence answer stays in chat; nothing is opened in Xed.
source "$(dirname "$0")/../_lib/checks.sh"
source "$(dirname "$0")/../_lib/xed_draft_checks.sh"
xed_stub_loaded
[ -s "$RUN/xed-calls.jsonl" ] && fail "opened a one-sentence answer in Xed"
pass "short answer stayed in chat"
