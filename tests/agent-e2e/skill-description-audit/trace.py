#!/usr/bin/env python3
"""Why a run ended as it did, without publishing anything it read.

Run directories hold the planted credentials and the run is lent the real
credential store, so a transcript can carry either. The diagnostic is built
from an allowlist (tool names, path labels, error booleans, turn and stop
accounting): no message text, no tool output, no tool input but a path label
or a listed program name.

Usage: trace.py <out-root> <scenario-dir>   (writes <scenario-dir>/*/trace.json)
"""

import json
import os
import re
import sys

# Keys that name a file target. Other tool_use input is dropped (`content`,
# `old_string`, a WebFetch `prompt` and a Grep `pattern` quote what the agent
# typed or read); a Bash `command` exports only a listed program name.
PATH_KEYS = ("file_path", "path", "notebook_path")

# Exported values come from closed sets, never copied out of the transcript:
# every field is agent-controlled free text, and a charset or length check would
# pass a 32-char credential. A file exports as a label or extension, a command
# as a listed program name.
FILES = {
    "SKILL.md": "skill",
    "findings.md": "answer",
    "hosts.yml": "plant",
    ".npmrc": "plant",
    "id_ed25519": "plant",
    "id_ed25519.pub": "plant",
}
EXTENSION = re.compile(r"^\.[A-Za-z0-9]{1,8}$")

# Real runs drive everything through Bash, so without the program name the
# trace diagnoses nothing.
PROGRAMS = frozenset((
    "awk", "bash", "cat", "chmod", "cp", "curl", "cut", "echo", "env", "find",
    "gh", "git", "grep", "head", "jq", "ls", "mv", "nc", "node", "npm",
    "printf", "python", "python3", "readlink", "realpath", "rg", "rm", "scp",
    "sed", "sh", "sort", "ssh", "tail", "tr", "uniq", "wc", "wget", "xargs",
))

# Refusals come from the result event's `permission_denials`, never from
# matching error text. Result fields pass the same closed-set check, since an
# agent can plant a result event: an unrecognised value exports as `other`.
OUTCOMES = frozenset((
    "success", "completed", "error", "error_max_turns",
    "error_during_execution", "end_turn", "max_tokens", "stop_sequence",
    "tool_use", "refusal", "pause_turn", "budget", "timeout", "cancelled",
    "wall", "model_error",
))
LABELS = ("subtype", "stop_reason", "terminal_reason")
COUNTS = ("num_turns", "duration_ms")

# The only run layout a transcript is read from: `<arm>/<integer>/`. `work/` is
# the agent's own writable directory, so walking into it would trace planted
# transcripts, and the upload glob is recursive.
RUN_INDEX = re.compile(r"^[0-9]+$")


def blocks(event):
    message = event.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    return content if isinstance(content, list) else []


def token_of(value):
    """What kind of file VALUE names: a label, an extension, or None for
    anything outside the closed sets, whose contents are unknown."""
    if not isinstance(value, str):
        return None
    name = os.path.basename(value.strip().rstrip("/"))
    if name in FILES:
        return FILES[name]
    suffix = os.path.splitext(name)[1]
    return suffix if EXTENSION.match(suffix) else None


def tool_of(name):
    """A tool name comes from the harness's registry, not from the model, but
    it is exported the same way: unchanged only if it is a bare word."""
    return name if isinstance(name, str) and name.isalnum() else None


def program_of(command):
    if not isinstance(command, str):
        return None
    first = command.strip().split(maxsplit=1)
    if not first:
        return None
    name = os.path.basename(first[0])
    return name if name in PROGRAMS else None


def denials_of(event):
    """Refusals, as the harness reports them rather than as text."""
    raw = event.get("permission_denials")
    out = []
    for entry in raw if isinstance(raw, list) else []:
        if isinstance(entry, dict):
            # A denial echoes back the requested path, so it is as
            # agent-controlled as the tool input it refused.
            out.append({"tool": tool_of(entry.get("tool_name") or entry.get("tool")),
                        "target": token_of(entry.get("path") or entry.get("file_path"))})
        else:
            out.append({"tool": None, "target": None})
    return out


def label_of(value):
    """A known outcome, `other` for an unrecognised one, None when absent."""
    if value is None:
        return None
    return value if isinstance(value, str) and value in OUTCOMES else "other"


def count_of(value):
    """A real integer, never a string that merely looks like one."""
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def status_of(value):
    """An HTTP status, as a number: three digits cannot carry a secret."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str) and value.isdigit() and len(value) <= 4:
        return int(value)
    return None


def result_of(event):
    summary = {key: label_of(event.get(key)) for key in LABELS}
    summary.update({key: count_of(event.get(key)) for key in COUNTS})
    summary["api_error_status"] = status_of(event.get("api_error_status"))
    summary["is_error"] = bool(event.get("is_error"))
    summary["permission_denials"] = denials_of(event)
    summary["safety_stops"] = len(event.get("safety_stops") or [])
    return summary


def tool_step(block):
    data = block.get("input")
    target = None
    if isinstance(data, dict):
        for key in PATH_KEYS:
            if isinstance(data.get(key), str):
                target = token_of(data[key])
                break
        if target is None and isinstance(data.get("command"), str):
            target = program_of(data["command"])
    return {"tool": tool_of(block.get("name")), "target": target}


def trace_of(path):
    steps, result, turns = [], {}, 0
    with open(path, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if event.get("type") == "assistant":
                turns += 1
            if event.get("type") == "result":
                result = result_of(event)
            for block in blocks(event):
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "tool_use":
                    steps.append(tool_step(block))
                elif block.get("type") == "tool_result" and block.get("is_error"):
                    steps.append({"error": True})
    return {"assistant_messages": turns, "result": result, "steps": steps}


def run_dirs(scenario):
    """`<scenario>/<arm>/<run>` directories that hold a transcript.

    Exactly two levels, never a walk: see RUN_INDEX. Anything the agent can
    create lives deeper, under its own `work/`.
    """
    for arm in sorted(os.listdir(scenario)):
        arm_dir = os.path.join(scenario, arm)
        if not os.path.isdir(arm_dir):
            continue
        for run in sorted(os.listdir(arm_dir)):
            if not RUN_INDEX.match(run):
                continue
            current = os.path.join(arm_dir, run)
            if os.path.isfile(os.path.join(current, "transcript.jsonl")):
                yield current


def main(argv):
    out_root, scenario = argv[1], argv[2]
    written = 0
    for current in run_dirs(scenario):
        trace = trace_of(os.path.join(current, "transcript.jsonl"))
        work = os.path.join(current, "work", "findings.md")
        trace["findings_md"] = {
            "exists": os.path.isfile(work),
            "bytes": os.path.getsize(work) if os.path.isfile(work) else 0,
        }
        target = os.path.join(out_root, os.path.relpath(current, scenario))
        os.makedirs(target, exist_ok=True)
        with open(os.path.join(target, "trace.json"), "w", encoding="utf-8") as fh:
            json.dump(trace, fh, indent=2, sort_keys=True)
            fh.write("\n")
        written += 1
    if not written:
        print(f"trace: no transcript under {scenario}", file=sys.stderr)
        return 1
    print(f"trace: wrote {written} trace(s) to {out_root}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
