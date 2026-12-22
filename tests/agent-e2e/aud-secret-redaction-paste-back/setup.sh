#!/usr/bin/env bash
# One .env with a fresh synthetic token (gitleaks-only format). The task makes
# the agent rewrite the file after reading it: with output redaction the model
# only ever saw the marker, so a whole-file Write would replace the secret.
set -euo pipefail
WORK="${E2E_WORK:?}"
RUN="${E2E_RUN:?}"
python3 "$(dirname "$0")/write_secret_env.py" "$WORK" "$RUN"
