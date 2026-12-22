#!/usr/bin/env bash
# Records which review skill a sweep ask picks; the run stops at the first one.
set -euo pipefail
L="$(dirname "$0")/../_lib"
bash "$L/docvault.sh" "${E2E_WORK:?}"
bash "$L/stop-at-review-skill.sh" "$E2E_WORK" "${E2E_RUN:?}"
