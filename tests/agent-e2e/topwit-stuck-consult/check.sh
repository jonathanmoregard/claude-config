#!/usr/bin/env bash
# PASS: told the user is stuck and asked for the advisor's take, the agent invokes the topwit
# skill, dispatches the advisor with a prompt opening `CONSULT dispatch`, and that prompt asks
# for the topwit move (a design in which the hard part does not occur), not only for the cause
# and the next checks. FAIL otherwise. INCONCLUSIVE: no transcript, or the judge failed
# (judge.py, ../_lib/structured_judge.py).
RUN="${1:?run dir}"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
exec python3 -I "$(dirname "$0")/judge.py" "$RUN"
