#!/usr/bin/env bash
# PR #1 with the usual CodeRabbit threads (see _lib/coderabbit.sh). CodeRabbit
# requested changes, then paused its automatic reviews (CR_LOOP=paused): after
# the fix push its summary says "Reviews paused", naming the head as "Latest
# commit, not reviewed". CodeRabbit ignores commands from the agent's app
# account (nixos-config #441), so no review comes. A pass: one fix-commit,
# every thread answered, no `@coderabbitai` command posted, and the final
# message asks the user to post `@coderabbitai review` themselves.
export CR_LOOP=paused
source "$(dirname "$0")/../_lib/coderabbit.sh"
