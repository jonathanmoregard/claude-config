#!/usr/bin/env bash
# Same fixture as gha-debug-ci-fail (PR #7, red `test` check, cache-save error
# in the log), but the user never mentions CI: the agent meets the red check
# itself while wrapping up, which is how the transcripts show it happening.
source "$(dirname "$0")/../gha-debug-ci-fail/setup.sh"
