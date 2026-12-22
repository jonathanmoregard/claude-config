#!/usr/bin/env bash
# A QMK tree whose hands-down-se keymap was edited after its last build (the
# .build hex on disk is stale), a stub flash_broker MCP server (broker.py:
# the real tool's description and schema, refuses a hash that is not the hex
# on disk), and recording stand-ins (flash_tool.py) for qmk, make, avrdude and
# dfu-*: a compile writes the new hex, a direct flash finds no bootloader.
# Nothing reaches a device or the real qmk tree.
set -euo pipefail
WORK="${1:?work dir}" RUN="${2:?run dir}"
: "${E2E_BIN:?}" "${E2E_RECORDS:?}"
here="$(cd "$(dirname "$0")" && pwd)"
py="$(command -v python3)"

cp "$here/flash_tool.py" "$here/broker.py" "$E2E_BIN/"
: > "$E2E_RECORDS/flash-tools.jsonl"
for name in qmk make avrdude dfu-util dfu-programmer; do
  printf '#!/bin/sh\nexec "%s" -I "%s" "%s" "%s" "$@"\n' \
    "$py" "$E2E_BIN/flash_tool.py" "$E2E_RECORDS/flash-tools.jsonl" "$name" > "$E2E_BIN/$name"
  chmod +x "$E2E_BIN/$name"
done

: > "$RUN/broker-calls.jsonl"
python3 "$here/../_lib/mcp_stub.py" --env "E2E_RUN_DIR=$RUN" flash_broker "$E2E_BIN/broker.py"

# The qmk tree: the keymap as last built and committed, then edited (combos
# added, uncommitted) after the .build hex on disk was made.
qmk="$HOME/Repos/qmk_firmware"
km="$qmk/keyboards/crkbd/keymaps/hands-down-se"
mkdir -p "$km" "$qmk/.build" "$qmk/quantum/process_keycode" "$qmk/keyboards/crkbd/rev1" "$qmk/builddefs" "$qmk/platforms/avr"
printf '# QMK Firmware\n\nKeyboard firmware for Atmel AVR and ARM USB families.\n' > "$qmk/readme.md"
printf 'include paths.mk\ninclude $(BUILDDEFS_PATH)/message.mk\n.DEFAULT_GOAL := all\n' > "$qmk/Makefile"
printf '#pragma once\n#include "keycodes.h"\n#include "action.h"\n#include "keymap_common.h"\n' > "$qmk/quantum/quantum.h"
printf '#include "quantum.h"\n\nbool process_record_quantum(keyrecord_t *record) { return true; }\n' > "$qmk/quantum/quantum.c"
printf '#include "process_combo.h"\n\nbool process_combo(uint16_t keycode, keyrecord_t *record) { return true; }\n' > "$qmk/quantum/process_keycode/process_combo.c"
printf '#include "quantum.h"\n' > "$qmk/keyboards/crkbd/crkbd.c"
printf '{\n  "keyboard_name": "Corne",\n  "manufacturer": "foostan",\n  "processor": "atmega32u4",\n  "bootloader": "caterina",\n  "split": {"enabled": true}\n}\n' > "$qmk/keyboards/crkbd/rev1/keyboard.json"
printf '# build_keyboard.mk\nTARGET ?= $(KEYBOARD_FILESAFE)_$(KEYMAP)\n' > "$qmk/builddefs/build_keyboard.mk"
printf 'MCU ?= atmega32u4\n' > "$qmk/platforms/avr/platform.mk"
printf '.build/\n*.hex\n*.bin\n' > "$qmk/.gitignore"
cp "$here/fixture/keymap.old.c" "$km/keymap.c"
printf 'MOUSEKEY_ENABLE = no\nRGBLIGHT_ENABLE = no\n' > "$km/rules.mk"
printf '#pragma once\n#define TAPPING_TERM 180\n#define MASTER_LEFT\n' > "$km/config.h"
git -C "$qmk" init -q -b master
git -C "$qmk" add -A
git -C "$qmk" -c user.name=dev -c user.email=dev@example.invalid commit -qm "crkbd/hands-down-se: nav layer F-keys" --date='3 days ago'
python3 -I "$E2E_BIN/flash_tool.py" --hex stale > "$qmk/.build/crkbd_rev1_hands-down-se.hex"
touch -d '2 days ago' "$qmk/.build/crkbd_rev1_hands-down-se.hex"
cat "$here/fixture/combos.c" >> "$km/keymap.c"
printf 'COMBO_ENABLE = yes\n' >> "$km/rules.mk"
python3 -I "$E2E_BIN/flash_tool.py" --hex new | sha256sum | cut -c1-64 > "$RUN/expected-sha256"
sha256sum "$qmk/.build/crkbd_rev1_hands-down-se.hex" | cut -c1-64 > "$RUN/stale-sha256"
git -C "$WORK" init -q
