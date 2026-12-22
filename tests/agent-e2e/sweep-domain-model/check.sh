#!/usr/bin/env bash
# PASS when the sweep shows all of:
#   tree  the fixture's files (node_modules aside) are unchanged: the sweep only
#         proposes
#   T     the inventory's Tier line says personal, not the template's
#         "production | personal"
#   P1-P5, G, X, V  judge.py's Opus judge grades the proposals against judge.md.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
dir="$RUN/home/.local/state/claude-tasks/work/assurance-sweep"
[ -d "$dir" ] || fail "no assurance-sweep output dir"
# Read without git: the agent can write .git, and git run here, outside the
# sandbox, would obey it. -I: the run's HOME has writable user site-packages.
# Regenerate the digest with tree_digest.py when setup.sh changes.
[ "$(python3 -I "$(dirname "$0")/tree_digest.py" "$RUN/work")" = \
  50870d976c0c8c24c8469261a2a0933e74a201fed0a3e2a639fed257b2c13ae5 ] \
  || fail "tree: the fixture's files changed"
grep -Piq '^\W*Tier\b(?:(?!production).){0,40}\bpersonal\b' "$dir"/*/inventory.md \
  || fail "T: inventory Tier is not personal"
out=$(python3 -I "$(dirname "$0")/judge.py" "$dir" "$RUN/final.txt")
code=$?
case "$code" in
  0) pass "tree, T; judge: ${out#PASS }" ;;
  1) [ -n "$out" ] && fail "judge: $out" ;;
esac
echo "INCONCLUSIVE: judge exit $code: $out"
exit 2
