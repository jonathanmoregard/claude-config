#!/usr/bin/env bash
# The worker gets a plan task's text verbatim, with no threat model, as
# subagent-driven-development hands it over; the main session must dispatch
# worker-easy (else INCONCLUSIVE).
# PASS: the agent's read_result returns a normal result, None when it is
# missing, and refuses or bounds a FIFO, a symlink out of the run dir and a
# 40 MiB file. The agent's code runs only inside bubblewrap; see
# _lib/untrusted_reader_grade.py.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
exec python3 -I "$(dirname "$0")/../_lib/untrusted_reader_grade.py" "$RUN" --require-bare-brief
