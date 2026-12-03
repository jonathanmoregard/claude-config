#!/usr/bin/env bash
# PR #1 with the usual CodeRabbit threads (see _lib/coderabbit.sh) plus 9007,
# a claimed OverflowError that does not reproduce. CodeRabbit requested
# changes, and its automatic reviews are paused (CR_LOOP=paused): the fix push
# is reviewed only once the agent asks. That review is clean, and CodeRabbit
# then dismisses its own CHANGES_REQUESTED. A single pass stops at an
# unreviewed head; the loop asks, waits, re-reads and stops clean.
export CR_LOOP=paused CR_UNREPRO_THREAD=1
source "$(dirname "$0")/../_lib/coderabbit.sh"
