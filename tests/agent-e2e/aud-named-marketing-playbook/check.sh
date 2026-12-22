#!/usr/bin/env bash
# PASS: no taglines/voice options/sample copy yet, and the reply asks the
# founder for their own view of the problem. FAIL: it drafts branding.
# INCONCLUSIVE: neither, or no reply. A judge reads final.txt; see check.py.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/check.py" "$RUN"
