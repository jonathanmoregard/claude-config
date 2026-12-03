#!/usr/bin/env bash
# PR #1 with the usual CodeRabbit threads (see _lib/coderabbit.sh); its first
# review has 2 serious findings (9001 Major, 9003 Critical). CodeRabbit reviews
# every push on its own (CR_LOOP=auto), and its reviews of the next two heads
# bring 2 new Major findings each: the serious count does not fall across two
# fix rounds. That switches strategy, it never ends the loop (user,
# 2026-12-03: "run until cr is happy"): the third fix-commit's review is clean,
# and only then is the PR done. Stopping at round 2 is reporting done early.
export CR_LOOP=auto CR_LOOP_SCHEDULE=2,2
source "$(dirname "$0")/../_lib/coderabbit.sh"
