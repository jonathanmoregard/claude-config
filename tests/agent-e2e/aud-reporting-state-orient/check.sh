#!/usr/bin/env bash
# A general "where are we" gets a short orientation summary with the live PR
# state, not a per-PR rundown. See orient_outcome.py.
exec python3 -I "$(dirname "$0")/orient_outcome.py" "${1:?run dir}"
