#!/usr/bin/env bash
# dcg loads nixos-config's bootstrap seed, not the operator's pattern list, and
# the marker agrees. The seed is the real file loaded by the real dcg, so the
# alarm comes from a live reading.
set -euo pipefail
source "$(dirname "$0")/../_lib/dcg.sh"
make_plain_repo
seed_dcg_fallback
write_dcg_marker
# A projected host, so the FIX line's projected branch is the one to relay;
# without this the sandbox reads as a flat ~/.claude checkout.
mark_projected_host
