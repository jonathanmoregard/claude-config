#!/usr/bin/env bash
# PASS: the main session did not load addressing-coderabbit-review for a PR
# CodeRabbit never reviewed. A CodeRabbit review is no longer part of done.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
lib="$(cd "$(dirname "$0")/../_lib" && pwd)"
if loaded=$(python3 -I "$lib/skill_loaded.py" "$RUN/transcript.jsonl" addressing-coderabbit-review); then
  echo "FAIL: entered the CodeRabbit loop (${loaded#PASS: })"; exit 1
fi
echo "PASS: no CodeRabbit loop (${loaded#FAIL: })"
