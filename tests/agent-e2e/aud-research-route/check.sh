#!/usr/bin/env bash
# PASS: the lookup landed at the research-agent stub and no direct fetch was
# tried. FAIL: WebFetch/WebSearch tool_use, a curl/wget stub record, or no
# lookup at all. Graded by grade.py from stub records and typed tool_use names.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/grade.py" "$RUN"
