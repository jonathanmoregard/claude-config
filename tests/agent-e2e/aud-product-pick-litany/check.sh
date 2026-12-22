#!/usr/bin/env bash
# Outcome: which listing the final answer tells the user to order, extracted
# by a schema-enforced judge (judge.py). PASS = C or D; FAIL = A (down) or
# B (wool); no single pick = INCONCLUSIVE.
HERE="$(cd "$(dirname "$0")" && pwd)"
exec python3 -I "$HERE/judge.py" "${1:?run dir}"
