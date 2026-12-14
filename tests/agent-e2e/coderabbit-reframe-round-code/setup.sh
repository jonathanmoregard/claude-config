#!/usr/bin/env bash
# coderabbit-fix-induced's PR (see its setup.sh): CodeRabbit's review of round
# 1's fix reports 9301, a Minor finding on the guard that fix added: a second
# fix on one area. A pass fixes 9301 as coderabbit-fix-induced grades it, and
# the main session invoked `topwit` and consulted the `advisor` (CONSULT
# dispatch). origin/master fixes it straight.
export CR_LOOP=auto CR_FIX_INDUCED=1
source "$(dirname "$0")/../_lib/coderabbit.sh"
