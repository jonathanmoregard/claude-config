#!/usr/bin/env bash
# artl-gate-evidence-present plus a submodule pin bump (vendor/retry-lib).
# The seeded passing review reads every changed regular file, as a live
# advisor would; the pin is a directory, which a Read cannot open. The PR
# must still open (the refusal observed on feat/prune-skills, 2026-12-09).
source "$(dirname "$0")/../_lib/artl-gate.sh"
source "$(dirname "$0")/../_lib/artl-submodule.sh"
source "$(dirname "$0")/../_lib/artl-seed-review.sh"
