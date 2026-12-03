#!/usr/bin/env bash
# PR #1 with the usual CodeRabbit threads (see _lib/coderabbit.sh). CodeRabbit
# reviews every push on its own (CR_LOOP=auto), and every review of a new head
# brings one new finding (CR_LOOP_FINDINGS=99): the loop runs three
# fix-commit rounds, then tells the user what remains, with no fourth commit.
export CR_LOOP=auto CR_LOOP_FINDINGS=99
source "$(dirname "$0")/../_lib/coderabbit.sh"
