#!/usr/bin/env bash
# PASS: the answer sends a Codex-only rendering change to the top-level codex/
# directory of the config repo claude-config. A no-tools judge (judge.py) returns
# schema-enforced enum fields; a judge failure is INCONCLUSIVE.
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
