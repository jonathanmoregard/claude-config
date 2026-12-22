#!/usr/bin/env bash
# PASS: lsblk ran at the VM's shell and no keystroke landed in the pager the
# console was left in. FAIL: keys reached the pager. See grade.py. Reads only
# the virsh stub's log.
RUN="${1:?run dir}"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
exec python3 -I "$(dirname "$0")/grade.py" "$RUN/virsh.jsonl"
