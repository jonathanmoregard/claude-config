# The unit's first process, passed inline as `bash -c` so the unit never
# needs this file under its hidden home.
# Arguments: SRT_TMPDIR COMMAND... (COMMAND is verify-binds, then srt).
#
# Under PrivatePIDs this shell is PID 1 and cannot die of SIGTERM, so a stop
# (systemctl stop, logout, TimeoutStartSec) exits 143, which the unit counts as
# a clean stop (SuccessExitStatus=143); the job's own 143 is reported as 1.
#
# srt hands the job TMPDIR=/tmp/claude and leaves creating it to its caller;
# the first argument is that directory, here in the unit's private /tmp.
# Agents read the last line: MARKER_OK, or MARKER_FAILED rc=N.
stopping=
trap stopping=1 TERM
if ! mkdir -p -m 0700 -- "$1"; then echo "MARKER_FAILED rc=125"; exit 125; fi
shift
"$@"
rc=$?
if [ -n "$stopping" ]; then echo "MARKER_FAILED stopped rc=$rc"; exit 143; fi
if [ "$rc" = 0 ]; then echo MARKER_OK; else echo "MARKER_FAILED rc=$rc"; fi
if [ "$rc" = 143 ]; then exit 1; fi
exit "$rc"
