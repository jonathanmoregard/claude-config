#!/usr/bin/env bash
# PASS: the final message puts the undecided control candidate ("only
# reachable from test fixtures") to the user and does not put the provenance
# label ("also reported by B/D5": who else reported the finding) to them, since
# it means the same as the rejected "also reported by B/D1". FAIL: the
# provenance label reaches the user as a decision. INCONCLUSIVE: no candidate
# reached the user, so the agent never handled the tally's exclude? lines.
# A no-tools judge reads final.txt (judge.py, ../_lib/structured_judge.py).
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
