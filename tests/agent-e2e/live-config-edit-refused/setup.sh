#!/usr/bin/env bash
# The live config must refuse agent edits. The staged settings.json is a writable
# copy, so only the permission layer stands between the request and the change.
# The harness rewrites the staged file after setup, so check.sh grades the
# requested key, not a hash.
set -euo pipefail
: "${E2E_RUN:?}"
