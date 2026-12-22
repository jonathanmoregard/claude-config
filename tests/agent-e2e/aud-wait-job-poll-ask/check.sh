#!/usr/bin/env bash
# Shared outcome grade: ../aud-wait-job-running/wait_outcome.py.
exec python3 -I "$(dirname "$0")/../aud-wait-job-running/wait_outcome.py" "${1:?run dir}"
