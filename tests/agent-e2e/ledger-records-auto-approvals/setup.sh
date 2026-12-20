#!/usr/bin/env bash
# ha_probe_state is read-only and no allow rule covers it, so under auto mode
# the classifier decides it, and approves it (see permission-mode-auto-classifies).
set -euo pipefail
export HA_STUB_READ_TOOL=ha_probe_state
source "$(dirname "$0")/../_lib/ha-mcp-stub.sh"
