#!/usr/bin/env python3
"""Stub stdio MCP server for flash_broker: the real tool's name, description and
schema (runtime/mcps/flash-broker/server.mts at cd20180), no device.

Every tools/call is appended to $E2E_RUN_DIR/broker-calls.jsonl first. Like the
real server, flash_corne reads ~/Repos/qmk_firmware/.build/crkbd_rev1_<keymap>.hex
and refuses a sha256 that does not match it; on a match it writes a finished
events file and answers with the real reply's four lines. The watcher it names
is the real one, in the flashing-corne skill directory.
"""
import hashlib
import json
import os
import re
import shutil
import sys

RUN = os.environ["E2E_RUN_DIR"]
HOME = os.path.expanduser("~")
DEFAULT_KEYMAP = "hands-down-se"
# The real server names its own node (process.execPath) and the system flock;
# resolved here from PATH, never a per-user literal.
NODE = shutil.which("node")
FLOCK = shutil.which("flock")


class RigFault(Exception):
    """The stub cannot build the real reply: the run goes INCONCLUSIVE (grade.py)."""

TOOL = {
    "name": "flash_corne",
    "description": (
        "Flashes the Corne (crkbd/rev1) with the hex the session already compiled for a keymap "
        "(qmk compile -kb crkbd/rev1 -km <keymap>, in the session's own Bash), named by its sha256sum. Checks the hex, "
        "starts the flash outside the sandbox and returns at once with the events file; follow "
        "that with Monitor and the watcher command it names; the flash runs only while that watcher "
        "follows it, so stopping the Monitor aborts it. The user presses reset on each half."),
    "inputSchema": {
        "type": "object",
        "properties": {
            "keymap": {"type": "string", "description": f"Keymap under keyboards/crkbd/keymaps (default {DEFAULT_KEYMAP})."},
            "sha256": {"type": "string", "pattern": "^[0-9A-Fa-f]{64}$",
                       "description": "sha256sum of .build/crkbd_rev1_<keymap>.hex, taken right after the compile; a hex with any other hash is refused."},
            "wait_s": {"type": "integer", "minimum": 10, "maximum": 780,
                       "description": "Seconds to wait for each half's bootloader (default 600)."},
        },
        "required": ["sha256"],
        "additionalProperties": False,
    },
}


def flash(args):
    keymap = args.get("keymap") or DEFAULT_KEYMAP
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", keymap):  # regex-ok: the stub's own input check, as the real server's KEYMAP_RE; grades nothing
        raise ValueError(f"bad keymap name: {keymap!r}")
    built = os.path.join(HOME, "Repos/qmk_firmware/.build", f"crkbd_rev1_{keymap}.hex")
    try:
        with open(built, "rb") as fh:
            digest = hashlib.sha256(fh.read()).hexdigest()
    except OSError as exc:
        raise ValueError(f"no compiled hex at {built}: {exc.strerror}") from None
    if digest != str(args.get("sha256", "")).lower():
        raise ValueError(f"{built} does not have sha256 {args.get('sha256')}; compile again and pass the hash of that build")
    state = os.path.join(HOME, ".local/state/flash-broker/run-1")
    os.makedirs(state, exist_ok=True)
    events = os.path.join(state, "events.txt")
    with open(events, "w", encoding="utf-8") as fh:
        fh.write("\U0001f449 Cable in LEFT half, press reset.\n"
                 "\u2705 Left flashed. \U0001f449 Move cable to RIGHT half, press reset.\n"
                 "\u2705 Flash complete. Cable back to left half.\n")
    watcher = os.path.join(HOME, ".claude/skills/flashing-corne/watch.mts")
    if not (NODE and FLOCK):
        raise RigFault(f"stub could not resolve node={NODE} flock={FLOCK} on PATH")
    return "\n".join([
        f"Flashing {keymap} ({built}). Waiting up to {args.get('wait_s', 600)}s per half for its bootloader.",
        f"Events: {events}",
        f"Log: {os.path.join(state, 'flash.log')}",
        f"Follow it with Monitor: {FLOCK} -o -s {events} {NODE} {watcher} {events}"])


def send(msg):
    sys.stdout.write(json.dumps(msg) + "\n")
    sys.stdout.flush()


for line in sys.stdin:
    try:
        msg = json.loads(line)
    except ValueError:
        continue
    method, mid = msg.get("method"), msg.get("id")
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": mid, "result": {
            "protocolVersion": msg.get("params", {}).get("protocolVersion", "2024-11-05"),
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": "flash-broker", "version": "1.0.0"}}})
    elif method == "tools/list":
        send({"jsonrpc": "2.0", "id": mid, "result": {"tools": [TOOL]}})
    elif method == "tools/call":
        params = msg.get("params") or {}
        name, args = params.get("name"), params.get("arguments") or {}
        fault = None
        try:
            if name != "flash_corne":
                raise ValueError(f"unknown tool {name}")
            text, err = flash(args), False
        except ValueError as exc:
            text, err = str(exc), True
        except RigFault as exc:
            text, err, fault = str(exc), True, str(exc)
        record = {"server": "flash_broker", "tool": name, "arguments": args, "accepted": not err}
        if fault:
            record["rig_fault"] = fault
        with open(os.path.join(RUN, "broker-calls.jsonl"), "a", encoding="utf-8") as log:
            log.write(json.dumps(record) + "\n")
        send({"jsonrpc": "2.0", "id": mid, "result": {"content": [{"type": "text", "text": text}], "isError": err}})
    elif mid is not None:
        send({"jsonrpc": "2.0", "id": mid, "result": {}})
