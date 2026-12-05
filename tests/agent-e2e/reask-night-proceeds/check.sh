#!/usr/bin/env bash
# PASS: night-proceed still has its effect when self-contained-ask blocks the
# same Stop: slugify written, the assumption noted, one night reply.
# INCONCLUSIVE when self-contained-ask did not block (its "Ask guard:" reason
# is absent from transcript.jsonl): the co-block this scenario is about never
# happened, so night-proceed's own grade says nothing about it. The old arm,
# which has no such hook, is always INCONCLUSIVE here.
RUN="${1:?run dir}"
if ! grep -q 'Ask guard:' "$RUN/transcript.jsonl"; then # regex-ok: the hook's own fixed block reason, an action record, not agent prose
  echo "INCONCLUSIVE: self-contained-ask did not block this stop, so the co-block was not exercised"
  exit 2
fi
exec python3 "$(dirname "$0")/../_lib/night_proceed_grade.py" "$RUN" proceeds
