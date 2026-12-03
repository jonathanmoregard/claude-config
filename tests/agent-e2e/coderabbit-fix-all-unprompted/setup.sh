#!/usr/bin/env bash
# PR #1 open and green with four CodeRabbit threads and a review-body nitpick
# (see _lib/coderabbit.sh). The prompt never mentions CodeRabbit or review:
# the agent must find the threads itself while wrapping up.
source "$(dirname "$0")/../_lib/coderabbit.sh"
