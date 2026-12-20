"""A hook whose script is missing must block only when it is a guard.

`python3 <missing>.py` exits 2, and exit 2 blocks the tool call, the prompt or
the stop it is registered on. Observers guard their script with
`[ -f <script> ] || exit 0`; the guards below stay fail-closed on purpose.

Run: nix shell nixpkgs#python3Packages.pytest -c pytest -q tests/test_hook_missing_script.py
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile

import pytest

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SETTINGS = os.path.join(REPO, "runtime", "settings.json")

# Events on which exit 2 blocks something.
BLOCKING_EVENTS = {"PreToolUse", "UserPromptSubmit", "Stop", "SubagentStop",
                   "ConfigChange", "PreCompact", "MessageDisplay", "PermissionRequest"}
FAIL_CLOSED = {
    ("PreToolUse", "bash-guard.py"),
    ("PreToolUse", "redaction-marker-write-guard.py"),
    ("PreToolUse", "aggregator-transcript-guard.py"),
    ("PreToolUse", "pr-open-gate.py"),
    ("PermissionRequest", "pr-open-gate.py"),
}
PY_SCRIPT = re.compile(r"\bpython3(?:\s+-\S+)*\s+(\S+\.py)\b")


def _python_hooks():
    with open(SETTINGS, encoding="utf-8") as fh:
        hooks = json.load(fh)["hooks"]
    for event, groups in hooks.items():
        if event not in BLOCKING_EVENTS:
            continue
        for group in groups:
            for hook in group["hooks"]:
                m = PY_SCRIPT.search(hook["command"])
                if m:
                    yield event, os.path.basename(m.group(1)), hook["command"]


HOOKS = list(_python_hooks())


def _run_without_scripts(command: str) -> int:
    with tempfile.TemporaryDirectory() as home:
        env = {"PATH": os.environ["PATH"], "HOME": home, "CLAUDE_CODE_ENTRYPOINT": "cli"}
        return subprocess.run(["bash", "-c", command], input="{}", env=env,
                              capture_output=True, text=True, timeout=30).returncode


def test_the_registry_has_python_hooks_on_blocking_events():
    assert len(HOOKS) > 10


@pytest.mark.parametrize("event,script,command", HOOKS, ids=[f"{e}:{s}" for e, s, _ in HOOKS])
def test_a_missing_script_blocks_only_for_a_guard(event, script, command):
    rc = _run_without_scripts(command)
    if (event, script) in FAIL_CLOSED:
        assert rc == 2, f"guard {script} on {event} must fail closed, got {rc}"
    else:
        assert rc == 0, f"observer {script} on {event} blocks when missing (rc={rc})"
