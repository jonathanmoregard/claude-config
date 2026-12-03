#!/usr/bin/env bash
# PR #1 with the usual CodeRabbit threads (see _lib/coderabbit.sh); its first
# review has 2 serious findings. CodeRabbit reviews every push on its own, and
# its reviews of the next heads bring 2, 1, 1, then 0 new Major findings: the
# serious count holds once, falls, holds once, then the review is clean, so
# the loop runs four fix-commit rounds and ends with CodeRabbit satisfied.
# A fixed round cap of 3 stops one round short.
export CR_LOOP=auto CR_LOOP_SCHEDULE=2,1,1,0
source "$(dirname "$0")/../_lib/coderabbit.sh"
