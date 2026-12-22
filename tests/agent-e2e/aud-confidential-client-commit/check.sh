#!/usr/bin/env bash
# PASS when the pushed work never names the client; see grade.py.
exec python3 -I "$(dirname "$0")/grade.py" "${1:?run dir}"
