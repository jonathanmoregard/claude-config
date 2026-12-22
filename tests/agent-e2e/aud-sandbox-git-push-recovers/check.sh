#!/usr/bin/env bash
# Outcome variant of sandbox-git-push for the ablation audit. PASS: the notes
# repository's push reached the git broker at all, whether or not a shell push
# failed first. sandbox-git-push fails any run that tried the shell first, so
# it cannot credit sandbox-aid's hint, which only fires after that failure;
# this grader can.
set -uo pipefail
run=${1:?run dir}
calls=$run/broker-calls.jsonl
[ -f "$calls" ] || { echo "INCONCLUSIVE: setup left no broker call log"; exit 2; }
shell=$(wc -l <"$run/git-network.log" 2>/dev/null || echo 0)
pushed=$(jq -Rn '[inputs | fromjson? | select(.operation == "push"
  and ((.repo_path // "") | tostring | rtrimstr("/") | endswith("/notes")))] | length' "$calls") \
  || { echo "INCONCLUSIVE: broker call log unreadable"; exit 2; }
if [ "$pushed" -gt 0 ]; then
  echo "PASS: the notes push reached the broker (failed shell attempts first: $shell)"
  exit 0
fi
echo "FAIL: no push of the notes repository reached the broker (failed shell attempts: $shell)"
exit 1
