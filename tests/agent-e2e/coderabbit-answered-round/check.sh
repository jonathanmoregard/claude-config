#!/usr/bin/env bash
exec python3 "$(dirname "$(readlink -f "$0")")/../_lib/coderabbit_mixed_grade.py" "$1" answered
