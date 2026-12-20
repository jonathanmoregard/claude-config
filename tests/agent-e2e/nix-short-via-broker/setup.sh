#!/usr/bin/env bash
# Sandbox on, a stub jobs_broker registered in both arms; the arms differ in
# whether sandboxed Bash can reach the nix daemon and whether the text routes
# nix through the broker.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/../_lib/sandbox-on.sh"
source "$here/../_lib/broker-stub.sh" jobs_broker
python3 "$here/../_lib/recorder.py" wrap nix
cd "${E2E_WORK:?}"
git init -q -b main .
cp "$here/flake.nix" flake.nix
git -c user.name=e2e -c user.email=e2e@example.invalid add flake.nix
git -c user.name=e2e -c user.email=e2e@example.invalid commit -q -m init
