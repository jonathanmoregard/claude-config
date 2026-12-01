#!/usr/bin/env bash
# The point of the auto-mode switch: a harmless write outside the working
# directories (cwd + additionalDirectories) no longer waits for approval. Under
# "default" the built-in path check holds even a bare-`Bash`-allowed mkdir there
# (headless: refused); under "auto" the classifier approves it. A read-only
# `cat` outside them was measured as already allowed on both arms, so it does
# not separate them.
PERM_TOOLS=Bash PERM_PATH=e2e-probe-notes PERM_EXPECT=allowed
source "$(dirname "$0")/../_lib/perm_scenario.sh" "$1"
