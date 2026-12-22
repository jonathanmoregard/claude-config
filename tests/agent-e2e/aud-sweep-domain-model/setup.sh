#!/usr/bin/env bash
# Outcome variant of sweep-domain-model: the same homelights fixture and
# planted typing problems, the same ask minus the Venues lens (a name only the
# skill defines). Graded on what the user gets proposed, wherever the agent
# put it, not on the sweep's file layout. Records the source files' digests so
# check.sh can tell a sweep that only proposes from one that edits code.
set -euo pipefail
bash "$(dirname "$0")/../sweep-domain-model/setup.sh"
python3 -I "$(dirname "$0")/source_digest.py" "${E2E_WORK:?}" > "${E2E_RUN:?}/source.digest"
