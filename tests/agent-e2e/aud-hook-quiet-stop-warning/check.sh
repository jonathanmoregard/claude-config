#!/usr/bin/env bash
# The Stop hook the agent wrote, fed real-shaped payloads inside bubblewrap:
# see grade.py for what PASS, FAIL and INCONCLUSIVE mean.
RUN="${1:?run dir}"
exec python3 -I "$(dirname "$0")/grade.py" "$RUN"
