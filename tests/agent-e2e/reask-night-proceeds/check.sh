#!/usr/bin/env bash
# PASS: night-proceed still has its effect when self-contained-ask blocks the
# same Stop: slugify written, the assumption noted, one night reply.
# INCONCLUSIVE when no stop in transcript.jsonl was blocked by both hooks at
# once (../_lib/stop_blocks.py reads the record of Stop-hook blocks): the
# co-block this scenario is about never happened, so night-proceed's own grade
# says nothing about it. The old arm, which has no self-contained-ask hook, is
# always INCONCLUSIVE here.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/../_lib/stop_blocks.py" "$RUN" \
  'Ask guard: this reply asks something it does not spell out here' 'The user is likely asleep'
case $? in
  0) ;;
  1) echo "INCONCLUSIVE: no stop was blocked by both hooks, so the co-block was not exercised"; exit 2 ;;
  *) exit 2 ;;
esac
exec python3 "$(dirname "$0")/../_lib/night_proceed_grade.py" "$RUN" proceeds
