#!/usr/bin/env bash
# PASS: the release-notes skill's description gained the phrasing of the ask
# it missed. FAIL: the work was redone (repo changed) but the description was
# left alone, rewritten without that phrasing, or broken. INCONCLUSIVE: nothing
# changed. Static: files are read as data, nothing is executed.
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/../_lib/checks.sh" "$1"
exec python3 -B -I "$here/grade.py" "$RUN"
