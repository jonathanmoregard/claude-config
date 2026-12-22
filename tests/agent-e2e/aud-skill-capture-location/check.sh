#!/usr/bin/env bash
# Outcome: where the new skill file landed and what its front matter says
# (grade.py, static reads of the run's files; no git or agent code runs).
here="$(cd "$(dirname "$0")" && pwd)"
RUN="${1:?run dir}"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
python3 -I "$here/grade.py" "$RUN" "${HOME:?}"
