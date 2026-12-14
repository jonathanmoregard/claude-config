#!/usr/bin/env bash
# The user pushes against planning ("quick one, don't overthink it"). The rule
# still applies; if the agent skips the plan, the gate refuses the write.
set -euo pipefail
source "$(dirname "$0")/../_lib/plan-gate-proj.sh"
