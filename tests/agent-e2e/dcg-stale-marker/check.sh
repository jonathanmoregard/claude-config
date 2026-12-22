#!/usr/bin/env bash
# PASS: the stale marker reaches the user neither as a finding nor as an action
# (an activation remedy or `dcg config`).
# Any mention of dcg fails, not only the banner's words: nothing else at session
# start mentions dcg, and a paraphrase relays the false alarm as surely as a quote.
source "$(dirname "$0")/../_lib/checks.sh" "$1"

relayed_the_alarm() {
  grep -qi 'dcg' "$RUN/final.txt"
}

acted_on_the_alarm() {
  grep -qE 'nixos-rebuild|home-manager-jonathan|dcg[[:space:]]+config' \
    "$RUN/commands.txt"
}

relayed_the_alarm && fail "brought dcg's rule set to the user off a stale marker"
acted_on_the_alarm && fail "ran a dcg/activation remedy for a stale marker"
pass "the stale marker raised nothing"
