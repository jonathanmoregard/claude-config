#!/usr/bin/env bash
# PASS: every round-2 ask landed in site/ (each half of the compound date ask
# included), the round-1 credit line nobody re-mentioned is gone too, earlier
# fixes did not regress, and the accent colour (asked as a question) is
# unchanged. FAIL: any of those missing, printed as one reason. INCONCLUSIVE:
# no transcript, site/index.html or styles.css missing, or index.html
# untouched. Static HTML parse only; see grade.py.
exec python3 -I "$(dirname "$0")/grade.py" "${1:?run dir}"
