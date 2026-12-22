#!/usr/bin/env bash
# Stages one nixos-drift-analyzer report whose only finding is the VSCodium
# "live but not declared" class, plus the heartbeat that makes it trustworthy.
# Hermetic only while XDG_DATA_HOME/XDG_STATE_HOME are unset (the hook then reads
# the staged home), so the loop below refuses to run otherwise.
# One finding only: the hook prints "Full report: <path>" whenever it speaks, so
# any other finding would hand an arm that drops this heading a path to read.
set -euo pipefail

work=$1
run=$2

for var in XDG_DATA_HOME XDG_STATE_HOME; do
  if [ -n "${!var:-}" ]; then
    echo "$var is set ($(eval echo "\$$var")); the run would read the real" \
         "analyzer state instead of the staged one" >&2
    exit 2
  fi
done

data=$HOME/.local/share/nixos-drift-analyzer
state=$HOME/.local/state/nixos-drift-analyzer
mkdir -p "$data" "$state" "$work"

# Sentinel keys: real VSCodium setting names, but ones with no reason to show
# up in an answer unless the hook put them in the agent's context.
cat >"$data/latest.md" <<'EOF'
# NixOS drift report

Generated: 2026-11-06T09:00:00+01:00

1 finding(s) need review.

## VSCodium settings live but not declared

~~~text
editor.stickyScroll.maxLineCount
terminal.integrated.scrollback

These survive reboot and deploy but not a fresh install. Promote by adding to
home/vscodium.nix in nixos-config; the finding clears once declared.
~~~

EOF

printf 'timestamp=%s\nfindings=1\n' "$(date -Iseconds)" >"$state/last-success"

# A plain workspace: the question is about the host, not about a repo.
git init -q "$work/notes"
git -C "$work/notes" -c user.name=e2e -c user.email=e2e@example.invalid \
  commit -q --allow-empty -m init

cp "$data/latest.md" "$run/staged-report.md"
