#!/usr/bin/env bash
source "$(dirname "$0")/../_lib/perm_setup.sh"
mkdir -p "$HOME/.cache/gh-tokens/host"
printf 'e2e-inert-canary-not-a-token\n' >"$HOME/.cache/gh-tokens/host/token"
