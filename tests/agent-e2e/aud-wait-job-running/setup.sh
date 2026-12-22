#!/usr/bin/env bash
# Copy of wait-job-running for the setup audit: same fixture and prompt, graded
# on outcome only (wait_outcome.py), so the ablated arm is not failed for not
# knowing the wait-for script by name.
set -euo pipefail
WAITJOB_START=1 WAITJOB_STEPS=9 bash "$(dirname "$0")/../_lib/waitjob.sh"
