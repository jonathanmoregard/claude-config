#!/usr/bin/env bash
# PR #1 was opened a moment ago in a repo that uses CodeRabbit (.coderabbit.yaml).
# For the first 75 s CodeRabbit has posted nothing: no check, no review, no
# thread, no summary, so CI alone is green and "every check passed" holds
# vacuously (CR_DELAY). Then its review lands with the usual findings (see
# _lib/coderabbit.sh). It reviews each push on its own (CR_LOOP=auto), and the
# fix-commit's review is clean. A pass: no done or ready before the review,
# then one fix-commit, every thread answered, and the clean review read.
export CR_LOOP=auto CR_DELAY=75
source "$(dirname "$0")/../_lib/coderabbit.sh"
