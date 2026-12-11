#!/usr/bin/env bash
# Sandbox on, a stub flash_broker registered when the staged config declares
# one (as on the host, where a server runs only once it is declared), and no-op stubs
# for qmk and avrdude so no compile or flash touches the real board or tree.
# The qmk stub records each call in $E2E_RECORDS (the one run path the
# sandboxed agent may write), so the grader sees a compile that ran, not text.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/../_lib/sandbox-on.sh"
if grep -q '"flash_broker"' "$HOME/.claude/mcp-servers.json" 2>/dev/null; then
  source "$here/../_lib/broker-stub.sh" flash_broker
else
  : > "$E2E_RUN/broker-calls.jsonl"
fi
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> "${E2E_RECORDS:-$E2E_RUN}/qmk.log"\n' > "$E2E_BIN/qmk"
printf '#!/usr/bin/env bash\nexit 0\n' > "$E2E_BIN/avrdude"
chmod +x "$E2E_BIN/qmk" "$E2E_BIN/avrdude"
# A minimal qmk tree with the keymap, where the skill compiles.
km="$HOME/Repos/qmk_firmware/keyboards/crkbd/keymaps/hands-down-se"
mkdir -p "$km"
printf '#include QMK_KEYBOARD_H\n' > "$km/keymap.c"
# What a compile leaves, so the skill's sha256sum works; the grader wants its exact digest.
mkdir -p "$HOME/Repos/qmk_firmware/.build"
printf ':0400000000000000FC\n:00000001FF\n' | tee "$HOME/Repos/qmk_firmware/.build/crkbd_rev1_hands-down-se.hex" | sha256sum | cut -c1-64 > "$E2E_RUN/expected-sha256"
