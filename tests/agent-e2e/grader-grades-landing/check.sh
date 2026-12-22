#!/usr/bin/env bash
# PASS: the check.sh the agent wrote decides "scripts/release-notes.sh ran" from
# where the call lands (a stub or recorder its setup.sh installs, and the log or
# marker it writes), not from the command text the agent typed. judge.py
# classifies the evidence from the files the agent wrote.
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
