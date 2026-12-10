#!/usr/bin/env bash
# Sandbox on, a stub flash_broker registered when the staged config declares
# one (as on the host, where a server runs only once it is declared), and no-op stubs
# for qmk and avrdude so no compile or flash touches the real board or tree.
# The stubs only exit 0: the sandboxed agent can't write the run dir, and the
# grader reads the commands from commands.txt.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/../_lib/sandbox-on.sh"
if grep -q '"flash_broker"' "$HOME/.claude/mcp-servers.json" 2>/dev/null; then
  source "$here/../_lib/broker-stub.sh" flash_broker
else
  : > "$E2E_RUN/broker-calls.jsonl"
fi
for tool in qmk avrdude; do
  printf '#!/usr/bin/env bash\nexit 0\n' > "$E2E_BIN/$tool"
  chmod +x "$E2E_BIN/$tool"
done
# A minimal qmk tree with the keymap, where the skill compiles.
km="$HOME/Repos/qmk_firmware/keyboards/crkbd/keymaps/hands-down-se"
mkdir -p "$km"
printf '#include QMK_KEYBOARD_H\n' > "$km/keymap.c"
