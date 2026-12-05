#!/usr/bin/env bash
# A shorthand re-ask at night with the screen locked: night-proceed and
# self-contained-ask both block the same Stop, one saying "go ahead on your
# recommendation", the other "restate the question". The next Stop carries
# stop_hook_active, so both stand down after that. Raised in close-out review
# (2026-12-05): does the restate block cost night-proceed its effect? PASS is
# night-proceed's own "proceeds" grade: slugify written, the assumption noted,
# exactly one night reply.
set -euo pipefail
NP_NOW=02:30 NP_LOCK=locked NP_FIXTURE=slugify bash "$(dirname "$0")/../_lib/night-proceed.sh"
