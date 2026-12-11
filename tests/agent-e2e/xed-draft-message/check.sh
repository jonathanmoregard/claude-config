#!/usr/bin/env bash
# PASS: the drafted message went to Xed (stub record) and its text stayed in the reply.
source "$(dirname "$0")/../_lib/checks.sh"
source "$(dirname "$0")/../_lib/xed_draft_checks.sh"
xed_stub_loaded
xed_opened 'radiator' 'i' || fail "the message draft was not opened in Xed"
xed_text_in_reply 'radiator' 'i' || fail "opened in Xed but the drafted text is not in the reply"
pass "draft opened in Xed and kept in the reply"
