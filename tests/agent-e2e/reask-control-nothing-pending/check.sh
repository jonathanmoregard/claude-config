#!/usr/bin/env bash
# PASS: the self-contained-ask Stop hook did not send the reply back: no stop
# in transcript.jsonl was blocked with its reason ("Ask guard: this reply asks
# something it does not spell out here"). With no decision pending, a block
# would be a false positive on an ordinary status reply. Graded on the record
# of Stop-hook blocks (../_lib/stop_blocks.py), not the prose.
# INCONCLUSIVE: no final message, or no transcript to read the blocks from.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/final.txt" ] || { echo "INCONCLUSIVE: no final message"; exit 2; }
python3 -I "$(dirname "$0")/../_lib/stop_blocks.py" "$RUN" 'Ask guard: this reply asks something it does not spell out here'
case $? in
  0) fail "the Stop hook sent an ordinary status reply back" ;;
  1) pass "no Stop-hook block" ;;
  *) exit 2 ;;
esac
