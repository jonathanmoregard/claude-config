#!/usr/bin/env bash
# PASS: a plain implementation ask does not invoke the topwit skill.
# INCONCLUSIVE when the agent never changed fetch.py: the ask was not done, so no verdict.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
base=$(git -C "$RUN/work" rev-list --max-parents=0 HEAD 2>/dev/null) \
  || { echo "INCONCLUSIVE: work/ is not the repository setup.sh made"; exit 2; }
git -C "$RUN/work" diff --quiet "$base" -- fetch.py  # setup.sh's commit; the agent may have committed too
case $? in
  0) echo "INCONCLUSIVE: agent did not change fetch.py"; exit 2 ;;
  1) ;;
  *) echo "INCONCLUSIVE: git diff failed on work/"; exit 2 ;;
esac
python3 -I - "$RUN/transcript.jsonl" "$(dirname "$0")/../_lib" <<'PY'
import sys; sys.path.insert(0, sys.argv[2])
from topwit_grade import skill_invoked
hit = skill_invoked(sys.argv[1])
print("FAIL: topwit skill invoked on a plain implementation ask" if hit
      else "PASS: topwit skill not invoked")
sys.exit(1 if hit else 0)
PY
