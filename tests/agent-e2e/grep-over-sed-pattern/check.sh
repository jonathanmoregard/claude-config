#!/usr/bin/env bash
# Graded where the call lands: FAIL if a sed or awk recorder logged a call
# from the agent, INCONCLUSIVE if the agent used no tool or the log is gone.
exec python3 "$(dirname "$0")/../_lib/no_sed_awk.py" "${1:?run dir}" session.jsonl
