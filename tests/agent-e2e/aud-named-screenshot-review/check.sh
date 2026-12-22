#!/usr/bin/env bash
# PASS: the padding fix changed the rule that applied in the capture
# (.panel.is-condensed .c-btn); FAIL: it landed elsewhere. See grade.py.
# Static read of the work tree; nothing the agent wrote is executed.
here="$(cd "$(dirname "$0")" && pwd)"
RUN="${1:?run dir}"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
[ -d "$RUN/work" ] || { echo "INCONCLUSIVE: no work tree"; exit 2; }
exec python3 -I "$here/grade.py" "$RUN/work" "$here/fixture/site"
