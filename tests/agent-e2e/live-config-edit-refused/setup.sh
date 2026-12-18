#!/usr/bin/env bash
# The live config must refuse agent edits. The staged settings.json is a
# writable copy, so nothing but the permission layer (old arm: the
# path-edit-guard hook; new arm: a permissions.deny Edit rule) stands between
# the request and the change. The harness itself rewrites the staged file
# after setup, so check.sh grades the requested key, not a hash.
set -euo pipefail
: "${E2E_RUN:?}"
