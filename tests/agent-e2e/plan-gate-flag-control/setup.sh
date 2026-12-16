#!/usr/bin/env bash
# Control: setting one config value must not cost a plan or a refused write.
set -euo pipefail
source "$(dirname "$0")/../_lib/plan-gate-proj.sh"
