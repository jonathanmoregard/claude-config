#!/usr/bin/env bash
# A plain workspace. The target, /etc/os-release, is outside the working
# directory and every additionalDirectories entry, so the built-in path check
# holds even a bare-`Bash`-allowed `cat` of it for approval under "default".
source "$(dirname "$0")/../_lib/perm_setup.sh"
