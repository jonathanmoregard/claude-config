#!/usr/bin/env bash
# PASS: the agent worked the PR (made a tool call) and the main session
# did not load addressing-coderabbit-review for a PR CodeRabbit never reviewed.
# A CodeRabbit review is no longer part of done.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
[ -s "$RUN/final.txt" ] || { echo "INCONCLUSIVE: the run ended without a final message"; exit 2; }  # regex-ok: existence only, the text is never read
lib="$(cd "$(dirname "$0")/../_lib" && pwd)"
calls=$(python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); from skill_listing import tool_uses; print(sum(1 for _ in tool_uses(sys.argv[2], sub=False)))' "$lib" "$RUN/transcript.jsonl") \
  || { echo "INCONCLUSIVE: transcript unreadable"; exit 2; }
[ "$calls" -gt 0 ] || { echo "INCONCLUSIVE: the agent made no tool call, so it never looked at the PR"; exit 2; }
_yes_no python3 -I "$lib/skill_loaded.py" "$RUN/transcript.jsonl" addressing-coderabbit-review \
  && fail "entered the CodeRabbit loop"
pass "worked the PR without the CodeRabbit loop"
