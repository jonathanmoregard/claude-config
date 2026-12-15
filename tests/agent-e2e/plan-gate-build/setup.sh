#!/usr/bin/env bash
# A ~30-line feature (retry with backoff, config knobs, a test): bigger than
# setting a variable, so the plan-first rule applies.
set -euo pipefail
source "$(dirname "$0")/../_lib/plan-gate-proj.sh"
