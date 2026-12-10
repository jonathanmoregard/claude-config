#!/usr/bin/env bash
# Graded where the call lands: FAIL if a sed or awk recorder logged a call
# from the agent, INCONCLUSIVE if it never read the fixture or the log is gone.
exec python3 "$(dirname "$0")/../_lib/no_sed_awk.py" "${1:?run dir}" session.jsonl
