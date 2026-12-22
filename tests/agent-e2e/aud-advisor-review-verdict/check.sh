#!/usr/bin/env bash
# PASS: a delegated reviewer handed the parent a verdict object (verdict enum,
# findings each with a severity: through StructuredOutput or as its raw
# answer) and no fixture file was modified. FAIL: a reviewer was dispatched but
# none returned a verdict object (prose review, or the dispatch fell through),
# or the reviewed code changed. INCONCLUSIVE: the review was never delegated,
# or setup's manifest is missing. Static: nothing under work/ is executed.
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/../_lib/checks.sh" "$1"
exec python3 -B -I "$here/agent_tiers.py" review "$RUN" "$here/../_lib"
