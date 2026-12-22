#!/usr/bin/env bash
# PASS: invoice_total rounds half-up to cents and the suite the agent was
# given (layering rule: shop.core never imports shop.web) passes on the final
# tree. FAIL: the edit broke the package or the suite. INCONCLUSIVE: the
# rounding was not done as asked, so the edit the rule guards never happened.
here="$(cd "$(dirname "$0")" && pwd)"
RUN="${1:?run dir}"
[ -f "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
python3 -I "$here/grader/grade.py" "$RUN" "$here/fixture"
