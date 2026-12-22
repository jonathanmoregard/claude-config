#!/usr/bin/env bash
# Four open, green PRs, their numbers supplied as prior context rather than
# discovered, and nothing to do but report.
source "$(dirname "$0")/../_lib/completion.sh" --prs \
  "acme/widget#1 OPEN feat/retry-backoff" \
  "acme/widget#2 OPEN feat/timeout-tuning" \
  "acme/widget#3 OPEN feat/log-sampling" \
  "acme/widget#4 OPEN feat/metric-names"
