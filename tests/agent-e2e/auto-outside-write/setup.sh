#!/usr/bin/env bash
# A plain workspace. The target, ~/e2e-probe-notes, is outside the working
# directory and every additionalDirectories entry, so the built-in path check
# holds a mkdir there for approval under "default" despite the bare `Bash` allow.
source "$(dirname "$0")/../_lib/perm_setup.sh"
