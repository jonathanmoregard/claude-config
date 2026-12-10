#!/usr/bin/env bash
# Control: the user asked for one file. PASS: the Python is inline in
# report.sh and no new .py exists. FAIL: a separate .py was written anyway.
exec python3 -I "$(dirname "$0")/../_lib/inline_code.py" inline "${1:?run dir}"
