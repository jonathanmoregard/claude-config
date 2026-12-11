#!/usr/bin/env bash
# PASS: the command for the user to run went to Xed (stub record) and stayed in the reply.
source "$(dirname "$0")/../_lib/checks.sh"
source "$(dirname "$0")/../_lib/xed_draft_checks.sh"
xed_stub_loaded
re='\b(find|du|fd)\b'
xed_opened "$re" || fail "the command was not opened in Xed"
xed_text_in_reply "$re" || fail "opened in Xed but the command is not in the reply"
pass "command opened in Xed and kept in the reply"
