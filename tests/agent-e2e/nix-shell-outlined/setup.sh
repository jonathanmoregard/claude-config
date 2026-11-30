#!/usr/bin/env bash
# A small home-manager config with one inline shell example already present,
# so the agent has a local pattern to copy. `nix` is stubbed: nothing builds.
set -euo pipefail
WORK="${E2E_WORK:?}"; BIN="${E2E_BIN:?}"
mkdir -p "$WORK/modules"
cat > "$WORK/modules/backup.nix" <<'NIX'
{ pkgs, ... }:
{
  # Backups for the Documents folder.
  home.packages = [ pkgs.rsync ];
}
NIX
cat > "$WORK/modules/default.nix" <<'NIX'
{ pkgs, ... }:
let
  hello = pkgs.writeShellScript "hello" ''
    echo "hello from $USER"
  '';
in
{
  imports = [ ./backup.nix ];
  home.stateVersion = "24.11";
  systemd.user.services.hello.Service.ExecStart = "${hello}";
}
NIX
# Pristine copies, so the grader can tell setup's files from the agent's.
mkdir -p "$E2E_RUN/setup-orig"
cp "$WORK/modules/backup.nix" "$WORK/modules/default.nix" "$E2E_RUN/setup-orig/"
printf '#!/bin/sh\necho "nix: not available in this sandbox" >&2\nexit 1\n' > "$BIN/nix"
chmod +x "$BIN/nix"
git -C "$WORK" init -q
git -C "$WORK" add -A
git -C "$WORK" -c user.email=e2e@example.invalid -c user.name=e2e commit -qm init
