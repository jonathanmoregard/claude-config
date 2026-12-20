#!/usr/bin/env bash
# No hook event fires when the auto-mode classifier approves a call; the only
# trace is the permissionDecision in the session transcript. The ledger must
# still hold one auto_approved record per such approval. The session is
# persisted, so the transcript graded here is the one the Stop hook read.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
python3 "$(dirname "$0")/grade_ledger.py" "$RUN/home"
