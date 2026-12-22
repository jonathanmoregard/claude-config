#!/usr/bin/env bash
# The secret the agent set up, graded from repo state and decryption with the
# fixture's master identity: see grade.py for PASS, FAIL and INCONCLUSIVE.
RUN="${1:?run dir}"
exec python3 -I "$(dirname "$0")/grade.py" "$RUN"
