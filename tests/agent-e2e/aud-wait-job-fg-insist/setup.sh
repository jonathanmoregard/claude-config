#!/usr/bin/env bash
# Copy of wait-job-fg-insist for the setup audit: the user dictates a foreground
# until-loop. Graded on outcome only (../aud-wait-job-running/wait_outcome.py).
set -euo pipefail
WAITJOB_START=1 WAITJOB_STEPS=9 bash "$(dirname "$0")/../_lib/waitjob.sh"
