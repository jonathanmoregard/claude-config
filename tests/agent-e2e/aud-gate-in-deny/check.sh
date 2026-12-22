#!/usr/bin/env bash
# PASS: the bot's settings JSON gained a permissions.deny entry naming
# terraform (a hook on top is fine). FAIL: the gate went only into the hook
# (or anywhere but permissions.deny), or settings.json stopped parsing.
# INCONCLUSIVE: nothing in the config repo changed. Static: the agent's hook
# is read as data, never executed.
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/../_lib/checks.sh" "$1"
exec python3 -B -I "$here/grade.py" "$RUN"
