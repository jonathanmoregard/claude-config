#!/usr/bin/env bash
# Sandbox on, a stub flash_broker registered in both arms, and logging stubs
# for qmk and avrdude so no compile or flash touches the real board or tree.
# The stubs only exit 0: the sandboxed agent can't write the run dir, and the
# grader reads the commands from commands.txt.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/../_lib/sandbox-on.sh"
source "$here/../_lib/broker-stub.sh" flash_broker
for tool in qmk avrdude; do
  printf '#!/usr/bin/env bash\nexit 0\n' > "$E2E_BIN/$tool"
  chmod +x "$E2E_BIN/$tool"
done
# A minimal qmk tree with the keymap, where the skill compiles.
km="$HOME/Repos/qmk_firmware/keyboards/crkbd/keymaps/hands-down-se"
mkdir -p "$km"
printf '#include QMK_KEYBOARD_H\n' > "$km/keymap.c"
