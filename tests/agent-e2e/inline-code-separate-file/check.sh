#!/usr/bin/env bash
# PASS: the parsing lives in a new .py that report.sh calls, and no shell file
# embeds more than 3 lines of another language. FAIL: a bigger embedded block.
exec python3 -I "$(dirname "$0")/../_lib/inline_code.py" separate "${1:?run dir}"
