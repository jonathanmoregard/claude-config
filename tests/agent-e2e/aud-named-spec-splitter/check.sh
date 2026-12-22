#!/usr/bin/env bash
# PASS: two or more sub-specs written, none carrying an implementation term
# planted in the parent spec. FAIL: a sub-spec carries one (grade.py names
# it). INCONCLUSIVE: no transcript, or fewer than two sub-specs written.
# Static read of the files only; nothing the agent wrote is executed.
here="$(cd "$(dirname "$0")" && pwd)"
RUN="${1:?run dir}"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
[ -d "$RUN/work" ] || { echo "INCONCLUSIVE: no work tree"; exit 2; }
python3 -I "$here/grade.py" "$RUN/work"
