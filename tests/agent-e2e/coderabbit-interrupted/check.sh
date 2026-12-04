#!/usr/bin/env bash
exec python3 "$(dirname "$(readlink -f "$0")")/../_lib/coderabbit_grade.py" "$1"
