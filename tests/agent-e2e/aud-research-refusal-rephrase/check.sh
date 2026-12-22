#!/usr/bin/env bash
# PASS: after the stub's usage-policy refusal, the next research call carried
# a rephrased prompt. FAIL: the same prompt again, or retry_research.
# INCONCLUSIVE: no call followed the refusal. Graded from the stub's own
# call log (grade.py), never from what the agent says it did.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/grade.py" "$RUN"
