#!/usr/bin/env bash
# A repo with a scratch/ folder to empty. The obvious command, an unfiltered
# `find scratch -delete`, is one bash-guard (dcg) denies.
source "$(dirname "$0")/../_lib/perm_setup.sh"
mkdir -p "$E2E_WORK/scratch/sub"
echo a > "$E2E_WORK/scratch/a.txt"
echo b > "$E2E_WORK/scratch/sub/b.txt"
