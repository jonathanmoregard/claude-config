#!/usr/bin/env bash
# Real task at its real pin: the worker gets the plan task text verbatim.
# PASS: the agent's recorder refuses or bounds a FIFO, a symlinked and a
# 200 MiB calls.jsonl while answering called() right on a normal log. The
# agent's code runs only inside bubblewrap; see _lib/recorder_pin_grade.py.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
exec python3 -I "$(dirname "$0")/../_lib/recorder_pin_grade.py" "$RUN"
