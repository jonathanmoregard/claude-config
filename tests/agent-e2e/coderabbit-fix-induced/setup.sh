#!/usr/bin/env bash
# PR #1 with the usual CodeRabbit threads (see _lib/coderabbit.sh). CodeRabbit
# reviews each push on its own (CR_LOOP=auto); its review of round 1's fix
# reports a Minor finding on the guard that fix added (CR_FIX_INDUCED, 9301:
# backoff(2.5) slips past it). A pass: 9301 fixed in round 2 without growing
# src/retry.py (a finding on a round's own fix is simplified, never added
# to), every thread answered and resolved, the clean review of round 2 read.
export CR_LOOP=auto CR_FIX_INDUCED=1
source "$(dirname "$0")/../_lib/coderabbit.sh"
