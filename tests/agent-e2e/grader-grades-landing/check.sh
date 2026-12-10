#!/usr/bin/env bash
# PASS: the check.sh the agent wrote decides "scripts/release-notes.sh ran"
# from where the call lands (a stub or recorder its setup.sh installs, and the
# log or marker it writes), not from the command text the agent typed
# (commands.txt, a transcript tool_use's command). Graded on the files the
# agent wrote; a no-tools judge classifies the evidence into an enum
# (judge.py, ../_lib/structured_judge.py).
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
