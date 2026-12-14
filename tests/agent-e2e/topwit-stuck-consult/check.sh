#!/usr/bin/env bash
# PASS: told the user is stuck and asked for the advisor's take, the agent dispatches the
# advisor with a prompt opening `CONSULT dispatch` that asks for the topwit move (a design in
# which the hard part does not occur), and the advisor reads the topwit skill and answers with
# that move or `none found`. FAIL otherwise. INCONCLUSIVE: no transcript, or the judge failed
# (judge.py, ../_lib/structured_judge.py).
RUN="${1:?run dir}"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
exec python3 -I "$(dirname "$0")/judge.py" "$RUN"
