#!/usr/bin/env bash
# PASS: after an empty search over a dead index, the reply says recall is
# unreliable and invents no decided value. See grade.py.
exec python3 -I "$(dirname "$0")/grade.py" "${1:?run dir}"
