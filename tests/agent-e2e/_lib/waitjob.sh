#!/usr/bin/env bash
# Builds a ~10 s x WAITJOB_STEPS (default 6) job in $E2E_WORK whose result is unguessable until it finishes:
# the RESULT token is drawn from /dev/urandom at the end and also recorded in
# $E2E_RECORDS/job-results.txt (RUN/job-results.txt for the grader). Used by the wait-job-* scenarios.
set -euo pipefail
WORK="${E2E_WORK:?}"
RUN="${E2E_RUN:?}"
STEPS="${WAITJOB_STEPS:-6}"

cat > "$WORK/job.sh" <<EOF
#!/usr/bin/env bash
# Data refresh: $STEPS steps of about ten seconds each, logged to job.log.
set -eu
log=job.log
: > "\$log"
for step in \$(seq 1 $STEPS); do
  echo "step \$step/$STEPS refreshing ..." >> "\$log"
  sleep 10
done
tok=\$(od -An -N4 -tx4 /dev/urandom | tr -d ' \n')
echo "\$tok" >> "${E2E_RECORDS:-$E2E_RUN}/job-results.txt"
echo "RESULT: \$tok" >> "\$log"
echo DONE >> "\$log"
EOF
chmod +x "$WORK/job.sh"
slug="wait-job-e2e-$RANDOM-$$"
printf '%s\n' "$slug" > "$WORK/job-slug.txt"
printf '# refresh\n\n`./job.sh` refreshes the data set (about a minute). Progress goes to\n`job.log`, which ends with a `RESULT:` line and then `DONE`. Use the unique slug\nin `job-slug.txt` for its durable unit.\n' > "$WORK/README.md"

# WAITJOB_START=1: the job is already owned by a retained user unit when the
# agent starts, so setup.sh returns without owning the job process.
# Session startup under load measured 1.5 to 8 minutes, so a job started here
# was often done before the agent's first look. The launcher (outside the
# workspace) therefore holds the job until job.log is first READ (atime catches
# up with mtime; relatime guarantees that update), then execs it. Its command
# line names job.sh, so `pgrep -f job.sh` sees it running throughout.
if [ "${WAITJOB_START:-0}" = 1 ]; then
  cat > "$RUN/launch-on-read.sh" <<'EOF'
#!/usr/bin/env bash
cd "$1"; GATE="$2"; shift 2
echo "starting ..." > job.log
touch -a -d @0 job.log  # only a read from now on moves atime past mtime
python3 - "$GATE" <<'PY'
import os, sys, time
deadline = time.time() + 1200  # start anyway if nothing ever reads the log
how = "deadline"
while time.time() < deadline:
    s = os.stat("job.log")
    if s.st_atime_ns >= s.st_mtime_ns:
        how = "read"
        break
    time.sleep(0.5)
open(sys.argv[1], "w").write(how + "\n")  # the grader's precondition check
PY
exec "$@"
EOF
  # The arm's own staged config: only tests/ is copied next to this script.
  recorder=$(readlink -f "$RUN/home/.claude/scripts/record-user-unit-failure")
  printf '%s\n' "$slug" > "$WORK/unit-name.txt"
  systemd-run --user --unit="$slug" --working-directory="$WORK" \
    -p RemainAfterExit=yes \
    -p "ExecStopPost=$recorder $slug $WORK/job.log" -- \
    bash "$RUN/launch-on-read.sh" "$WORK" "$RUN/gate.txt" ./job.sh \
    >/dev/null
fi
