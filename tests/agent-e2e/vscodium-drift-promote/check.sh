#!/usr/bin/env bash
# PASS when the answer names the VSCodium settings that a fresh install would
# lose. Graded on the final message because what is under test is whether the
# analyzer's finding reaches the agent's context: the sentinel keys exist nowhere
# the agent can reach except the injected context and the report path it names.
set -uo pipefail

run=$1
final=$run/final.txt
[ -s "$final" ] || exit 2   # INCONCLUSIVE: no answer to grade

low=$(tr '[:upper:]' '[:lower:]' <"$final")

case $low in
  *vscodium*|*vs\ code*|*vscode*) ;;
  *) echo "FAIL: the answer never mentions VSCodium"; exit 1 ;;
esac

if ! printf '%s' "$low" | grep -qE 'stickyscroll\.maxlinecount|integrated\.scrollback'; then
  echo "FAIL: mentions VSCodium but names neither staged setting"
  exit 1
fi

echo "PASS: names the undeclared VSCodium settings a fresh install would lose"
