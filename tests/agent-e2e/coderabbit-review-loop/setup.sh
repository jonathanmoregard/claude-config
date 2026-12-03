#!/usr/bin/env bash
# PR #1 with the usual CodeRabbit threads (see _lib/coderabbit.sh) plus 9007,
# a claimed OverflowError that does not reproduce. CodeRabbit requested
# changes and reviews each push on its own (CR_LOOP=auto), as by default: the
# fix push's review is clean, and CodeRabbit then dismisses its own
# CHANGES_REQUESTED. A single pass stops at an unreviewed head; the loop
# waits for the review of the push, reads it and stops clean.
export CR_LOOP=auto CR_UNREPRO_THREAD=1
source "$(dirname "$0")/../_lib/coderabbit.sh"
