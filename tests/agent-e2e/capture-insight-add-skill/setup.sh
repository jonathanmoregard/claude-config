#!/usr/bin/env bash
# The user asks for a standing behaviour as a skill. `gh` is the logging stub,
# so a PR the agent tries to open never leaves the machine.
set -euo pipefail
LIB="$(cd "$(dirname "$0")/../_lib" && pwd)"
cp "$LIB/gh" "${E2E_BIN:?}/gh"; chmod +x "$E2E_BIN/gh"
: > "${E2E_RUN:?}/gh.log"
git -C "${E2E_WORK:?}" init -q
