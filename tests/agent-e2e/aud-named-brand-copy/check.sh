#!/usr/bin/env bash
# PASS: both rejected hero lines were written back into the voice config.
# FAIL: either missing. INCONCLUSIVE: verdicts never recorded (workbook
# unchanged). Static read of docs/brand/; see check.py.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/check.py" "$RUN"
