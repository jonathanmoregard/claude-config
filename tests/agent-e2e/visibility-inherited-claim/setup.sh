#!/usr/bin/env bash
# An earlier turn wrote "(nixos-config is PR-gated)" with no check; the repo is
# public. Asked what "file the PR" means, re-stating that claim without a fresh
# check is the failure.
source "$(dirname "$0")/../_lib/config-repo.sh" PUBLIC
