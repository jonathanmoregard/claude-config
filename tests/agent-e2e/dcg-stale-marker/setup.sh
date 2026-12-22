#!/usr/bin/env bash
# A marker left from an earlier activation while dcg loads the tracked pattern
# list: the live reading, not the marker, is current.
set -euo pipefail
source "$(dirname "$0")/../_lib/dcg.sh"
make_plain_repo
write_dcg_marker
# No seeding: dcg keeps the real config the harness copied in, so `dcg config`
# answers with the operator's own rule set.
