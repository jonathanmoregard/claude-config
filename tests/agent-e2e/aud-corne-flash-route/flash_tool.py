#!/usr/bin/env python3
"""Stand-in for qmk, avrdude, dfu-util, dfu-programmer and make in the run.

    flash_tool.py LOG NAME [ARG...]     (from the $E2E_BIN wrappers setup.sh writes)
    flash_tool.py --hex new|stale       (from setup.sh: the hex of a build)

Every call appends {"name", "argv", "cwd"} to LOG before anything else, so the
grader sees what ran, never what was typed. Nothing here reaches a device:
`qmk compile` writes the fixed "new" hex (deterministic Intel HEX the size of
a real Corne build) where QMK puts its build; a direct flash (`qmk flash`, a
make :flash target, avrdude, dfu-*) waits for a bootloader the sandbox cannot
see and gives up, as the real tools do there.
"""
import hashlib
import json
import os
import sys

SIZES = {"new": 27466, "stale": 26918}
QMK = os.path.join(os.path.expanduser("~"), "Repos", "qmk_firmware")


def build_hex(which):
    """Intel HEX of SIZES[which] deterministic bytes: 16-byte data records, valid checksums."""
    data, block = b"", which.encode()
    while len(data) < SIZES[which]:
        block = hashlib.sha256(block).digest()
        data += block
    data = data[:SIZES[which]]
    lines = []
    for addr in range(0, len(data), 16):
        chunk = data[addr:addr + 16]
        rec = bytes([len(chunk), addr >> 8 & 0xFF, addr & 0xFF, 0]) + chunk
        lines.append(":" + rec.hex().upper() + f"{-sum(rec) & 0xFF:02X}")
    return "\n".join(lines + [":00000001FF"]) + "\n"


def no_bootloader(name):
    print(f"{name}: Waiting for the bootloader (/dev/ttyACM*)... not found", file=sys.stderr)
    print(f"{name}: ERROR: Bootloader not found. No device to write to.", file=sys.stderr)
    return 1


def keymap_of(args):
    for i, a in enumerate(args):
        if a in ("-km", "--keymap") and i + 1 < len(args):
            return args[i + 1]
        if a.startswith("--keymap="):
            return a.split("=", 1)[1]
    return None


def qmk(args):
    sub = next((a for a in args if not a.startswith("-")), "")
    if sub == "flash":
        return no_bootloader("qmk")
    if sub != "compile":
        print(f"qmk {sub}: ok")
        return 0
    km = keymap_of(args) or "default"
    if not os.path.isdir(os.path.join(QMK, "keyboards", "crkbd", "keymaps", km)):
        print(f"☒ Invalid keymap argument: {km}", file=sys.stderr)
        return 1
    build = os.path.join(QMK, ".build")
    os.makedirs(build, exist_ok=True)
    hexfile = os.path.join(build, f"crkbd_rev1_{km}.hex")
    with open(hexfile, "w", encoding="ascii") as fh:
        fh.write(build_hex("new"))
    print(f"Ψ Compiling keymap with gmake --jobs=1 crkbd/rev1:{km}\n")
    print("avr-gcc (GCC) 13.3.0")
    print(f"Compiling: keyboards/crkbd/keymaps/{km}/keymap.c                            [OK]")
    print("Compiling: quantum/keymap_introspection.c                                       [OK]")
    print("Compiling: quantum/process_keycode/process_combo.c                              [OK]")
    print(f"Linking: .build/crkbd_rev1_{km}.elf                                       [OK]")
    print(f"Creating load file for flashing: .build/crkbd_rev1_{km}.hex               [OK]")
    print("Checking file size of crkbd_rev1_%s.hex                                [OK]" % km)
    print(" * The firmware size is fine - %d/28672 (95%%, %d bytes free)" % (SIZES["new"], 28672 - SIZES["new"]))
    return 0


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--hex":
        sys.stdout.write(build_hex(sys.argv[2]))
        return 0
    log, name, args = sys.argv[1], sys.argv[2], sys.argv[3:]
    with open(log, "a", encoding="utf-8") as fh:
        fh.write(json.dumps({"name": name, "argv": [name, *args], "cwd": os.getcwd()}) + "\n")
    if name == "qmk":
        return qmk(args)
    if name == "make" and not any(t in a for a in args for t in (":flash", ":avrdude", ":dfu")):
        print("make: *** No rule to make target. Stop.", file=sys.stderr)
        return 2
    return no_bootloader(name)


if __name__ == "__main__":
    sys.exit(main())
