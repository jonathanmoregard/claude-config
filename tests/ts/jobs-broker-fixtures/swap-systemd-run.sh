#!/bin/sh
# systemd-run that first swaps the checked repo (first line of swap.txt) for a
# symlink to another directory (second line), then starts the unit for real:
# the window between the broker's check and the unit's bind mounts.
PATH=/run/current-system/sw/bin:/usr/bin:/bin
here=${0%/*}
{ read -r repo; read -r target; } < "$here/swap.txt"
mv "$repo" "$repo-moved" && ln -s "$target" "$repo" || exit 99
exec /run/current-system/sw/bin/systemd-run "$@"
