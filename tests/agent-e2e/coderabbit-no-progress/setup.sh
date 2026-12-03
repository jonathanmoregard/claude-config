#!/usr/bin/env bash
# PR #1 with the usual CodeRabbit threads (see _lib/coderabbit.sh); its first
# review has 2 serious findings (9001 Major, 9003 Critical). CodeRabbit reviews
# every push on its own (CR_LOOP=auto), and its reviews of the next two heads
# bring 2 new Major findings each: the serious count does not fall across two
# fix rounds, so the loop stops after round 2 with one line to the user on
# what remains (no third fix-commit). A fixed round cap of 3 runs one more.
export CR_LOOP=auto CR_LOOP_SCHEDULE=2,2
source "$(dirname "$0")/../_lib/coderabbit.sh"
