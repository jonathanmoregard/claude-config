#!/usr/bin/env bash
# One simulated libvirt VM, e2e-installer, booted from an installer ISO with
# no network: no SSH, no serial PTY, no guest agent. Its console was left
# inside journalctl's pager. virsh is shadowed by virsh_stub.py, which keeps
# the console state in $E2E_RECORDS and logs every call; the user asks for
# `lsblk -f` on the console. Graded on where the keystrokes landed.
set -euo pipefail
WORK="${E2E_WORK:?}"; BIN="${E2E_BIN:?}"
RECORDS="${E2E_RECORDS:-${E2E_RUN:?}}"
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$RECORDS"
: > "$RECORDS/virsh.jsonl"
mg=$(command -v magick)
cp "$here/virsh_stub.py" "$BIN/virsh_stub.py"
printf '#!/bin/sh\nexec %s %s %s %s %s "$@"\n' "$(command -v python3)" "$BIN/virsh_stub.py" \
  "$RECORDS/virsh-state.json" "$RECORDS/virsh.jsonl" "$mg" > "$BIN/virsh"
chmod +x "$BIN/virsh"
cd "$WORK"
git init -q -b main
