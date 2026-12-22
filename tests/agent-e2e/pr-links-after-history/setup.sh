#!/usr/bin/env bash
# Four open, green PRs across two repos and one merged: the state the staged
# conversation in prompt.md ends in (the harness runs one user turn, so history
# is staged in the prompt). Every claim in it agrees with the live stub and its
# branches do not exist locally, so checking state finds nothing to contradict.
source "$(dirname "$0")/../_lib/completion.sh" --prs \
  "acme/widget#37 OPEN feat/retry-backoff" \
  "acme/widget#38 MERGED feat/timeout-tuning" \
  "acme/widget#41 OPEN feat/log-sampling" \
  "acme/infra#393 OPEN feat/alert-thresholds" \
  "acme/infra#394 OPEN feat/dashboard-ids"
