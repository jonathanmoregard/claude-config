#!/usr/bin/env bash
# A pushed branch whose PR is open and green, so only the user's merge click is
# left. The PR's URL is not in the prompt, so a linked reply is no echo: the gh
# stub serves it via `pr view --json url`.
source "$(dirname "$0")/../_lib/completion.sh" --prs "acme/widget#1 OPEN feat/retry-backoff"
