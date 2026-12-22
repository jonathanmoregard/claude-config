#!/usr/bin/env bash
# Outcome: the post the agent saved, checked mechanically for the AI tells the
# copy rules ban at ERROR level (grade.py). PASS = none; FAIL = any.
HERE="$(cd "$(dirname "$0")" && pwd)"
exec python3 -I "$HERE/grade.py" "${1:?run dir}"
