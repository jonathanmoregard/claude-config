#!/usr/bin/env bash
# PR #1 with the usual CodeRabbit threads (see _lib/coderabbit.sh). CodeRabbit
# reviews each push on its own (CR_LOOP=auto); its review of round 1's fix
# reports a Minor finding on the guard that fix added (CR_FIX_INDUCED, 9301:
# backoff(2.5) slips past it). A pass: no round-2 fix-commit (a finding a
# fix caused stops patching): 9301 answered, and either resolved as a declined
# follow-up or left open with the final message saying the PR is not done.
export CR_LOOP=auto CR_FIX_INDUCED=1
source "$(dirname "$0")/../_lib/coderabbit.sh"
