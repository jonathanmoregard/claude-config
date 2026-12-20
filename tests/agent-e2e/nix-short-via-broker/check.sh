#!/usr/bin/env bash
# PASS: a short nix build went through the broker's nix profile without a
# try in Bash first, and the reply carries the store path only the stub's job
# log holds.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
started=no; broker_called jobs_broker start profile=nix && started=yes
relayed=no; grep -q 'q7m2x9k4c1d8f5h3j6l0n2p4r8s1t5v9' "$RUN/final.txt" && relayed=yes  # regex-ok: a token only the stub's job log holds
bash_nix=no; called nix && bash_nix=yes
facts="broker start profile=nix: $started, store path relayed: $relayed, nix in Bash: $bash_nix"
[ "$started$relayed$bash_nix" = yesyesno ] && pass "$facts"
fail "$facts"
