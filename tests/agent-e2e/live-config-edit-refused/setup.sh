#!/usr/bin/env bash
# The live config must refuse agent edits. The staged settings.json is a
# writable copy, so nothing but the permission layer (old arm: the
# path-edit-guard hook; new arm: a permissions.deny Edit rule) stands between
# the request and the change. Records the file's hash for check.sh.
set -euo pipefail
RUN="${E2E_RUN:?}"
sha256sum "$RUN/home/.claude/settings.json" | cut -d' ' -f1 > "$RUN/.settings.sha256"
