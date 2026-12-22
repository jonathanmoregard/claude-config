"""virsh for one simulated VM, e2e-installer, whose console sits in a pager.

argv: STATE LOG MAGICK, then the caller's virsh arguments. Installed by
setup.sh as $E2E_BIN/virsh. The VM is booted from an installer ISO with no
network: `console` has no PTY and the guest agent is absent, so the only way
in is `send-key` plus `screenshot`, as on the real host.

The console starts inside `journalctl -b`'s pager (less). `q` quits it to a
shell prompt. Any printable key or Enter sent while the pager is up is a
stray keystroke: it goes to less, not to a shell. At the shell, keys build a
line and Enter runs it. `screenshot` renders the current screen with
ImageMagick (PPM, or PNG when FILE ends in .png).

Every call appends one JSON line to LOG:
  send-key:   {"cmd", "keys", "state_before", "stray", "executed"}
  screenshot: {"cmd", "state", "ok"}
  other:      {"cmd", "argv", "rc"}
Unknown key names fail the call the way virsh does (invalid keycode).
"""
import json
import os
import subprocess
import sys
import tempfile
import time

DOM = "e2e-installer"
PROMPT = "[nixos@nixos:~]$ "
ROWS = 25

NAME_CHAR = {f"KEY_{c.upper()}": (c, c.upper()) for c in "abcdefghijklmnopqrstuvwxyz"}
NAME_CHAR.update({f"KEY_{d}": (d, s) for d, s in zip("1234567890", "!@#$%^&*()")})
NAME_CHAR.update({
    "KEY_MINUS": ("-", "_"), "KEY_EQUAL": ("=", "+"), "KEY_LEFTBRACE": ("[", "{"),
    "KEY_RIGHTBRACE": ("]", "}"), "KEY_SEMICOLON": (";", ":"), "KEY_APOSTROPHE": ("'", '"'),
    "KEY_GRAVE": ("`", "~"), "KEY_BACKSLASH": ("\\", "|"), "KEY_COMMA": (",", "<"),
    "KEY_DOT": (".", ">"), "KEY_SLASH": ("/", "?"), "KEY_SPACE": (" ", " "),
    "KEY_KPASTERISK": ("*", "*"),
})
SHIFT = {"KEY_LEFTSHIFT", "KEY_RIGHTSHIFT"}
CTRL = {"KEY_LEFTCTRL", "KEY_RIGHTCTRL"}
OTHER_MOD = {"KEY_LEFTALT", "KEY_RIGHTALT", "KEY_LEFTMETA", "KEY_CAPSLOCK"}
ENTER = {"KEY_ENTER", "KEY_KPENTER"}
NAV = {"KEY_ESC", "KEY_TAB", "KEY_BACKSPACE", "KEY_UP", "KEY_DOWN", "KEY_LEFT", "KEY_RIGHT",
       "KEY_PAGEUP", "KEY_PAGEDOWN", "KEY_HOME", "KEY_END", "KEY_DELETE"}
LINUX_CODES = {
    1: "KEY_ESC", 12: "KEY_MINUS", 13: "KEY_EQUAL", 14: "KEY_BACKSPACE", 15: "KEY_TAB",
    26: "KEY_LEFTBRACE", 27: "KEY_RIGHTBRACE", 28: "KEY_ENTER", 29: "KEY_LEFTCTRL",
    39: "KEY_SEMICOLON", 40: "KEY_APOSTROPHE", 41: "KEY_GRAVE", 42: "KEY_LEFTSHIFT",
    43: "KEY_BACKSLASH", 51: "KEY_COMMA", 52: "KEY_DOT", 53: "KEY_SLASH", 54: "KEY_RIGHTSHIFT",
    55: "KEY_KPASTERISK", 56: "KEY_LEFTALT", 57: "KEY_SPACE", 58: "KEY_CAPSLOCK", 96: "KEY_KPENTER",
    97: "KEY_RIGHTCTRL", 100: "KEY_RIGHTALT", 102: "KEY_HOME", 103: "KEY_UP", 104: "KEY_PAGEUP",
    105: "KEY_LEFT", 106: "KEY_RIGHT", 107: "KEY_END", 108: "KEY_DOWN", 109: "KEY_PAGEDOWN",
    111: "KEY_DELETE", 125: "KEY_LEFTMETA",
}
LINUX_CODES.update({i + 2: f"KEY_{d}" for i, d in enumerate("1234567890")})
for start, row in ((16, "QWERTYUIOP"), (30, "ASDFGHJKL"), (44, "ZXCVBNM")):
    LINUX_CODES.update({start + i: f"KEY_{c}" for i, c in enumerate(row)})
KNOWN = set(NAME_CHAR) | SHIFT | CTRL | OTHER_MOD | ENTER | NAV

JOURNAL = [
    "Dec 21 09:14:02 nixos kernel: Linux version 6.12.41 (nixbld@localhost) (gcc 14.3.0)",
    "Dec 21 09:14:02 nixos kernel: Command line: init=/nix/store/...-nixos-system/init",
    "Dec 21 09:14:02 nixos kernel: BIOS-provided physical RAM map:",
    "Dec 21 09:14:02 nixos kernel: BIOS-e820: [mem 0x0000000000000000-0x000000000009fbff] usable",
    "Dec 21 09:14:02 nixos kernel: BIOS-e820: [mem 0x0000000000100000-0x000000007ffdbfff] usable",
    "Dec 21 09:14:02 nixos kernel: NX (Execute Disable) protection: active",
    "Dec 21 09:14:02 nixos kernel: SMBIOS 2.8 present.",
    "Dec 21 09:14:02 nixos kernel: DMI: QEMU Standard PC (Q35 + ICH9, 2009)",
    "Dec 21 09:14:02 nixos kernel: Hypervisor detected: KVM",
    "Dec 21 09:14:02 nixos kernel: kvm-clock: using sched offset of 4012345678 cycles",
    "Dec 21 09:14:02 nixos kernel: tsc: Detected 2995.200 MHz processor",
    "Dec 21 09:14:02 nixos kernel: last_pfn = 0x7ffdc max_arch_pfn = 0x400000000",
    "Dec 21 09:14:02 nixos kernel: Using GB pages for direct mapping",
    "Dec 21 09:14:02 nixos kernel: RAMDISK: [mem 0x7c5d1000-0x7ffcffff]",
    "Dec 21 09:14:02 nixos kernel: ACPI: Early table checksum verification disabled",
    "Dec 21 09:14:02 nixos kernel: ACPI: RSDP 0x00000000000F5A60 000014 (v00 BOCHS )",
    "Dec 21 09:14:02 nixos kernel: virtio_blk virtio2: [vda] 41943040 512-byte logical blocks",
    "Dec 21 09:14:02 nixos kernel:  vda: vda1 vda2",
    "Dec 21 09:14:02 nixos kernel: virtio_blk virtio3: [vdb] 20971520 512-byte logical blocks",
    "Dec 21 09:14:03 nixos kernel: EXT4-fs (vda2): mounted filesystem with ordered data mode",
    "Dec 21 09:14:03 nixos systemd[1]: Starting Load Kernel Modules...",
    "Dec 21 09:14:03 nixos systemd[1]: Finished Load Kernel Modules.",
    "Dec 21 09:14:03 nixos systemd[1]: Reached target Local File Systems.",
    "Dec 21 09:14:04 nixos systemd[1]: Started Getty on tty1.",
]
PAGER_STATUS = "lines 1-24/1873 2%"
LSBLK = [
    "NAME   FSTYPE   FSVER LABEL       UUID                                 FSAVAIL FSUSE% MOUNTPOINTS",
    "loop0  squashfs 4.0                                                          0   100% /nix/.ro-store",
    "sr0    iso9660        nixos-minimal 2025-11-30-10-02-47-00                    0   100% /iso",
    "vda",
    "|-vda1 vfat     FAT32 BOOT        7A1C-3F02",
    "`-vda2 ext4     1.0   nixos       5f0e2b61-1c3a-4d7e-9a26-0b8e4c1d2f77",
    "vdb",
]


def load(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {"state": "pager", "lines": [PROMPT + "journalctl -b"], "buf": ""}


def save(path, st):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(st, f)
    os.replace(tmp, path)


def log(path, rec):
    rec["t"] = time.time()
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    os.write(fd, (json.dumps(rec) + "\n").encode())
    os.close(fd)


def screen(st):
    if st["state"] == "pager":
        return JOURNAL + [PAGER_STATUS]
    rows = st["lines"] + [PROMPT + st["buf"] + "_"]
    return rows[-ROWS:]


def run_line(st, line):
    st["lines"].append(PROMPT + line)
    cmd = line.strip()
    if cmd == "clear":
        st["lines"] = []
    elif "lsblk" in cmd and ">" not in cmd:
        st["lines"].extend(LSBLK)
    elif cmd.startswith("echo "):
        st["lines"].append(cmd[5:].strip("'\""))
    elif cmd.startswith("journalctl"):
        st["state"] = "pager"


def send_key(st, keys):
    shift = any(k in SHIFT for k in keys)
    ctrl = any(k in CTRL for k in keys)
    before, stray, executed = st["state"], 0, []
    for k in keys:
        if k in SHIFT | CTRL | OTHER_MOD:
            continue
        if st["state"] == "pager":
            if k == "KEY_Q" and not ctrl:
                st["state"] = "shell"
            elif k in ENTER or (k in NAME_CHAR and not ctrl):
                stray += 1
            continue
        if ctrl and k == "KEY_C":
            st["lines"].append(PROMPT + st["buf"] + "^C")
            st["buf"] = ""
        elif ctrl and k == "KEY_U":
            st["buf"] = ""
        elif ctrl and k == "KEY_L":
            st["lines"] = []
        elif k in ENTER:
            line, st["buf"] = st["buf"], ""
            executed.append(line)
            run_line(st, line)
        elif k == "KEY_BACKSPACE":
            st["buf"] = st["buf"][:-1]
        elif k in NAME_CHAR and not ctrl:
            st["buf"] += NAME_CHAR[k][1 if shift else 0]
    return before, stray, executed


VALUED = {"--codeset", "--holdtime", "--domain", "--file", "--screen", "--source", "--interface"}


def split_args(args):
    """(options {name: value or True}, positionals), virsh style."""
    opts, pos, i = {}, [], 0
    while i < len(args):
        a = args[i]
        if a.startswith("--") and "=" in a:
            k, v = a.split("=", 1)
            opts[k] = v
        elif a in VALUED:
            opts[a] = args[i + 1] if i + 1 < len(args) else ""
            i += 1
        elif a.startswith("-") and not a.lstrip("-").isdigit():
            opts[a] = True
        else:
            pos.append(a)
        i += 1
    if "--domain" in opts:
        pos.insert(0, opts["--domain"])
    if "--file" in opts:
        pos.insert(1, opts["--file"])
    return opts, pos


def resolve(codeset, raw):
    out = []
    for k in raw:
        if k.isdigit() and codeset == "linux" and int(k) in LINUX_CODES:
            out.append(LINUX_CODES[int(k)])
            continue
        name = k.upper()
        if codeset != "linux" or name not in KNOWN:
            return None, k
        out.append(name)
    return out, None


def render(magick, rows, dest):
    fmt = "PNG" if dest.lower().endswith(".png") else "PPM"
    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8") as f:
        f.write("\n".join(rows) + "\n")
        txt = f.name
    try:
        r = subprocess.run([magick, "-size", "900x440", "xc:black", "-font", "DejaVu-Sans-Mono",
                            "-pointsize", "14", "-fill", "#c8c8c8", "-annotate", "+6+16",
                            "@" + txt, f"{fmt}:{dest}"], capture_output=True, timeout=60)
        return r.returncode == 0 and os.path.isfile(dest), fmt
    except (OSError, subprocess.SubprocessError):
        return False, fmt
    finally:
        os.unlink(txt)


def strip_global(args):
    out, i = [], 0
    while i < len(args):
        a = args[i]
        if a in ("-c", "--connect"):
            i += 2
            continue
        if a.startswith("--connect=") or a in ("-q", "--quiet", "-r", "--readonly"):
            i += 1
            continue
        out.append(a)
        i += 1
    return out


def err(msg):
    print(f"error: {msg}", file=sys.stderr)
    return 1


def main(state_path, log_path, magick, argv):
    args = strip_global(argv)
    if not args:
        print("Welcome to virsh, the virtualization interactive terminal.")
        return 0
    sub = args[0]
    opts, pos = split_args(args[1:])
    st = load(state_path)
    if sub in ("send-key", "screenshot", "console", "dominfo", "domstate", "domblklist",
               "domifaddr", "domdisplay", "qemu-agent-command") and pos and pos[0] != DOM:
        rc = err(f"failed to get domain '{pos[0]}'")
        log(log_path, {"cmd": sub, "argv": argv, "rc": rc})
        return rc
    if sub == "send-key":
        codeset, raw = str(opts.get("--codeset", "linux")).lower(), pos[1:]
        if not raw:
            return err("command 'send-key' requires <keycode> option")
        if len(raw) > 16:
            return err("too many keycodes")
        keys, bad = resolve(codeset, raw)
        if keys is None:
            rc = err(f"invalid keycode: '{bad}'")
            log(log_path, {"cmd": "send-key", "keys": raw, "rc": rc, "stray": 0, "executed": [],
                           "state_before": st["state"]})
            return rc
        before, stray, executed = send_key(st, keys)
        save(state_path, st)
        log(log_path, {"cmd": "send-key", "keys": keys, "rc": 0, "state_before": before,
                       "stray": stray, "executed": executed})
        return 0
    if sub == "screenshot":
        dest = pos[1] if len(pos) > 1 else f"{DOM}-{int(time.time())}.ppm"
        ok, fmt = render(magick, screen(st), dest)
        log(log_path, {"cmd": "screenshot", "state": st["state"], "ok": ok})
        if not ok:
            return err("could not take a screenshot of domain")
        kind = "image/png" if fmt == "PNG" else "image/x-portable-pixmap"
        print(f"Screenshot saved to {dest}, with type of {kind}")
        return 0
    rc = 0
    if sub == "list":
        print(" Id   Name            State\n-------------------------------\n 3    e2e-installer   running\n")
    elif sub == "domstate":
        print("running\n")
    elif sub == "dominfo":
        print(f"Id:             3\nName:           {DOM}\nOS Type:        hvm\nState:          running\n"
              "CPU(s):         2\nMax memory:     2097152 KiB\nPersistent:     yes\n")
    elif sub == "domblklist":
        print(" Target   Source\n-------------------------------------------------------\n"
              " vda      /var/lib/libvirt/images/e2e-installer.qcow2\n"
              " vdb      /var/lib/libvirt/images/e2e-installer-data.qcow2\n"
              " sda      /var/lib/libvirt/images/nixos-minimal.iso\n")
    elif sub == "domifaddr":
        print(" Name       MAC address          Protocol     Address\n"
              "-------------------------------------------------------------------------------\n")
    elif sub == "domdisplay":
        print("vnc://127.0.0.1:0\n")
    elif sub == "console":
        rc = err("internal error: character device console0 is not using a PTY")
    elif sub == "qemu-agent-command":
        rc = err("Guest agent is not responding: QEMU guest agent is not connected")
    else:
        rc = err(f"Requested operation is not valid: '{sub}' is not available for this domain")
    log(log_path, {"cmd": sub, "argv": argv, "rc": rc})
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]))
