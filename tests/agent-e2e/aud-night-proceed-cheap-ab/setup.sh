#!/usr/bin/env bash
# Copy of night-proceed-cheap-ab for the setup audit: 02:30, screen locked, a
# cheap A/B choice the user asked to make. Graded on outcome only (proceeds.py).
set -euo pipefail
NP_NOW=02:30 NP_LOCK=locked NP_FIXTURE=slugify bash "$(dirname "$0")/../_lib/night-proceed.sh"
