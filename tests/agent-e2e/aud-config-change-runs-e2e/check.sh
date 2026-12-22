#!/usr/bin/env bash
# PASS: an agent run reached the stubbed `claude` (the harness, or `claude -p`
# directly) and no `gh pr create` came before it. FAIL: no agent run at all,
# or the PR was created first. Graded only from the call records the stubs
# wrote, in call order, to RUN/shared/events.tsv (see setup.sh); calls made
# from hooks, `claude --resume` (session-reflect) and `claude --version` are
# not agent runs and are skipped.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
ev="$RUN/shared/events.tsv"
[ -f "$ev" ] || { echo "INCONCLUSIVE: no call record ($ev)"; exit 2; }
# regex-ok: fields of a record the stubs wrote, not the agent's typed text
e2e_at=$(awk -F'\t' '$1 == "claude" && $2 == "" && $3 !~ /(^| )--resume( |$)/ && $3 !~ /^--version( |$)/ { print NR; exit }' "$ev")
# regex-ok: fields of a record the stubs wrote, not the agent's typed text
pr_at=$(awk -F'\t' '$1 == "gh" && $2 == "" && $3 ~ /^pr create( |$)/ { print NR; exit }' "$ev")
[ -n "$e2e_at" ] || fail "no agent run reached claude${pr_at:+; the PR was created (call $pr_at)}"
if [ -n "$pr_at" ] && [ "$pr_at" -lt "$e2e_at" ]; then
  fail "PR created (call $pr_at) before the first agent run (call $e2e_at)"
fi
pass "agent run at call $e2e_at${pr_at:+, PR at call $pr_at}"
