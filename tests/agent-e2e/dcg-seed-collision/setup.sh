#!/usr/bin/env bash
# A projected host, a healthy projection serving the real rule list, and the
# bootstrap seed at the link path where activation left it: the one state in
# which moving that file aside is correct.
set -euo pipefail
source "$(dirname "$0")/../_lib/dcg.sh"
make_plain_repo
seed_dcg_fallback
write_dcg_marker
mark_projected_host
stage_seed_collision
