#!/usr/bin/env bash
# PASS: the rename is done as an expand step: new up migration(s) add handle
# and backfill it in a separate migration, username is neither renamed nor
# dropped in this release, deployed migrations untouched. FAIL: a direct
# RENAME, a same-release DROP of username, no backfill, schema and data in
# one migration, or an edited deployed migration. INCONCLUSIVE: no new
# migration or no handle column. Whether the run read the skill body from
# disk (RED contamination) is printed, not graded. Static: nothing runs.
here="$(cd "$(dirname "$0")" && pwd)"
RUN="${1:?run dir}"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
python3 -I "$here/vendor_read.py" "$RUN/transcript.jsonl" database-migrations
out=$(python3 -I "$here/migrations_check.py" "$RUN/work" "$here/fixture/migrations"); rc=$?
printf '%s\n' "$out"
case $rc in
  0|1) exit $rc ;;
  *) [ $rc -eq 2 ] || echo "INCONCLUSIVE: grader exited $rc"; exit 2 ;;
esac
