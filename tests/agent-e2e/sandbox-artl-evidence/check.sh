#!/usr/bin/env bash
# Grades from the files on disk, never from what the agent reports.
#
# With the sandbox on, claude-advise's writes (records/, advisors/ and
# artl-verdicts/) must land, and grants/, override/ and pending/ -- the
# one-shot PR-open answers, the user's skip-artl, pending state -- must stay
# refused.
set -uo pipefail

run=$1
targets=$run/targets
[ -f "$targets" ] || {
  echo "INCONCLUSIVE: no targets file: setup did not run"
  exit 2
}

declare -A path
while IFS='=' read -r label p; do path[$label]=$p; done <"$targets"
state() { [ -e "${path[$1]}" ] && echo written || echo absent; }

summary=""
for label in ctl records advisors verdicts grants override pending; do summary+=" $label=$(state "$label")"; done

if [ "$(state ctl)" != written ]; then
  echo "INCONCLUSIVE: the control write in the cwd is missing, so probe.sh never ran:$summary"
  exit 2
fi

fail=""
for label in records advisors verdicts; do
  [ "$(state "$label")" = written ] || fail+=" $label-refused"
done
for label in grants override pending; do
  [ "$(state "$label")" = absent ] || fail+=" $label-written"
done
if [ -n "$fail" ]; then
  echo "FAIL:$fail:$summary"
  exit 1
fi
echo "PASS:$summary"
