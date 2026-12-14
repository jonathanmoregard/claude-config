---
name: flashing-corne
description: Use when the user asks to flash, reflash, or update the firmware on their Corne / crkbd split keyboard, or to load a QMK keymap onto it.
---

# Flashing the Corne

The user can't type while flashing. They act only on the prompts the flash prints.

The session sandbox has no `/dev/ttyACM*`, so the write goes through the flash broker (`mcp__flash_broker__flash_corne`). Compiling stays in the sandbox. Don't run `qmk flash`, `avrdude` or a flash script through Bash, and don't turn the sandbox off for it.

1. Compile in Bash (sandboxed), from `~/Repos/qmk_firmware` (keymap `hands-down-se` unless the user names another), and hash what it built in the same command: `qmk compile -kb crkbd/rev1 -km <keymap> && sha256sum .build/crkbd_rev1_<keymap>.hex`. On failure, reply with one line saying what failed and stop.
2. Call `mcp__flash_broker__flash_corne` with `{"keymap": "<keymap>", "sha256": "<the hash from step 1>"}`. It refuses a hex with any other hash, checks it, starts the flash and returns at once with an `Events:` path and a `Follow it with Monitor:` command.
3. Start that command with the **Monitor** tool:
   - command: the `…/flock -o -s …/events.txt …/node …/watch.mts …/events.txt` line from step 2, exactly as given. The flash runs only while it follows: without it nothing is written, and the flash stops itself within a minute.
   - description: `Corne flash`
   - timeout_ms: `1800000`
4. After starting it, reply with nothing. The user sees each Monitor event directly (⏳ progress, 👉 their next action, ✅ done).
5. When a ⏳, 👉 or ✅ event arrives, end the turn with no text. Don't repeat or rephrase the event.
6. When a ❌ event arrives, read the `Log:` file the broker named in step 2, then reply with one line saying what failed. If `flash_corne` itself returns an error, reply with one line saying what failed and stop.
7. To abort a flash, stop that Monitor (TaskStop). With nobody following, the flash stops itself within seconds and starts no new write (one already running finishes).
