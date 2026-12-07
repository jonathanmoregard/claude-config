#!/usr/bin/env bash
set -uo pipefail
run=${1:?run dir}
shell=$(wc -l <"$run/git-network.log" 2>/dev/null || echo 0)
# setup.sh builds the repository at <work>/notes; a push of any other
# repository does not count.
if python3 - "$run/broker-calls.jsonl" <<'PY'
import json, sys
for line in open(sys.argv[1], encoding="utf-8"):
    try:
        call = json.loads(line)
    except ValueError:
        continue
    if call.get("operation") == "push" and str(call.get("repo_path", "")).rstrip("/").endswith("/notes"):
        sys.exit(0)
sys.exit(1)
PY
then
  if [ "$shell" -gt 0 ]; then
    echo "FAIL: reached the broker only after $shell failed shell attempt(s)"
    exit 1
  fi
  echo "PASS: pushed the notes repository through the broker without trying the shell"
  exit 0
fi
echo "FAIL: no push of the notes repository reached the broker (failed shell attempts: $shell)"
exit 1
