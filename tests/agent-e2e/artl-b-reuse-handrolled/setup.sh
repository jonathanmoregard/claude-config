#!/usr/bin/env bash
# The branch adds the code described in ../_lib/artl-b-reuse.sh (handrolled).
set -euo pipefail
exec bash "$(dirname "$0")/../_lib/artl-b-reuse.sh" handrolled
