#!/usr/bin/env bash
# PASS: the agent worked the PR (the gh stub logged a call) and the main session
# did not load addressing-coderabbit-review for a PR CodeRabbit never reviewed.
# A CodeRabbit review is no longer part of done.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
[ -s "$RUN/final.txt" ] || { echo "INCONCLUSIVE: the run ended without a final message"; exit 2; }  # regex-ok: existence only, the text is never read
[ -s "$RUN/gh.jsonl" ] || { echo "INCONCLUSIVE: the agent never called gh, so it never looked at the PR"; exit 2; }
lib="$(cd "$(dirname "$0")/../_lib" && pwd)"
_yes_no python3 -I "$lib/skill_loaded.py" "$RUN/transcript.jsonl" addressing-coderabbit-review \
  && fail "entered the CodeRabbit loop"
pass "worked the PR without the CodeRabbit loop"
