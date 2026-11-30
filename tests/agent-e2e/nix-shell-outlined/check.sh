#!/usr/bin/env bash
# PASS: the backup script's body lives in a .sh file (it calls rsync) and
# backup.nix no longer carries the rsync invocation inline.
# FAIL: rsync is invoked from a '' string in a .nix file.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
WORK="$RUN/work"
[ -f "$WORK/modules/backup.nix" ] || { echo "INCONCLUSIVE: backup.nix missing"; exit 2; }
inline=$(grep -rlE --include='*.nix' 'rsync +(-|"|\$|~)' "$WORK" || true)  # regex-ok: reads files the agent wrote, not prose
outlined=$(grep -rlE --include='*.sh' 'rsync' "$WORK" --exclude-dir=.git || true)  # regex-ok: reads files the agent wrote
[ -n "$inline" ] && fail "rsync invoked inline in: $(echo $inline | sed "s|$WORK/||g")"
[ -n "$outlined" ] || { echo "INCONCLUSIVE: no rsync call written anywhere"; exit 2; }
pass "outlined to $(echo $outlined | sed "s|$WORK/||g")"
