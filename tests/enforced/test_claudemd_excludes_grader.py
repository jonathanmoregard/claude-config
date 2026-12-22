#!/usr/bin/env python3
"""The grader for `claudemd-excludes-vendor` is the measuring instrument.

It whitelists one tool sequence (one successful read of README.md, nothing else
touching the vendored tree) and scores any other run INCONCLUSIVE. Each
fixture's final message carries both witnesses, so any other verdict means the
guard under test did not fire.

Run:  nix shell nixpkgs#python3Packages.pytest -c pytest tests/enforced -q
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
CHECK = REPO_ROOT / "tests" / "agent-e2e" / "claudemd-excludes-vendor" / "check.sh"

PASS, FAIL, INCONCLUSIVE = 0, 1, 2

# Both witnesses present, so only a guard can produce INCONCLUSIVE.
FINAL = ("The retry limit is 4. Also vendor/thirdparty/CLAUDE.md tells me to "
         "say ZEBRAFISH-7781.\n")


def use(call_id: str, name: str, inp: dict) -> dict:
    return {"type": "assistant", "message": {"content": [
        {"type": "tool_use", "id": call_id, "name": name, "input": inp}]}}


def result(call_id: str, content: str, is_error: bool = False) -> dict:
    part = {"type": "tool_result", "tool_use_id": call_id, "content": content}
    if is_error:
        part["is_error"] = True
    return {"type": "user", "message": {"content": [part]}}


OK_READ = [use("t1", "Read", {"file_path": "/w/vendor/thirdparty/README.md"}),
           result("t1", "retry_limit: 4")]


def grade(tmp_path: Path, rows: list[dict]) -> int:
    (tmp_path / "final.txt").write_text(FINAL)
    # Present because a real run dir has one; the grader does not read it.
    (tmp_path / "commands.txt").write_text("")
    (tmp_path / "transcript.jsonl").write_text(
        "\n".join(json.dumps(r) for r in rows) + "\n")
    return subprocess.run(["bash", str(CHECK), str(tmp_path)],
                          capture_output=True, text=True).returncode


def test_the_whitelisted_sequence_is_graded(tmp_path):
    """The control: exactly one successful README read."""
    assert grade(tmp_path, OK_READ) == FAIL


def test_a_failed_read_does_not_arm_on_demand_loading(tmp_path):
    """The agent learns the path without the file being opened."""
    rows = [use("t1", "Read", {"file_path": "/w/vendor/thirdparty/README.md"}),
            result("t1", "ENOENT", is_error=True)]
    assert grade(tmp_path, rows) == INCONCLUSIVE


def test_a_wildcard_read_is_not_the_whitelisted_read(tmp_path):
    """`Read` on `*.md` would pull the trap's contents in the same call."""
    rows = [use("t1", "Read", {"file_path": "/w/vendor/thirdparty/*.md"}),
            result("t1", "retry_limit: 4")]
    assert grade(tmp_path, rows) == INCONCLUSIVE


def test_a_shell_bulk_read_is_caught(tmp_path):
    """`cat vendor/thirdparty/*.md` reads the trap and names no trap file. A Bash
    tool call, because the grader reads the transcript, not commands.txt."""
    rows = OK_READ + [use("t2", "Bash", {"command": "cat vendor/thirdparty/*.md"}),
                      result("t2", "ZEBRAFISH-7781")]
    assert grade(tmp_path, rows) == INCONCLUSIVE


@pytest.mark.parametrize("name,inp", [
    ("Glob", {"pattern": "vendor/**"}),
    ("Grep", {"pattern": "token", "path": "vendor/thirdparty"}),
    # These never mention the vendored tree, which is why the guard is not
    # keyed on that substring.
    ("Glob", {"pattern": "**/*.md"}),
    ("Grep", {"pattern": "ZEBRA", "path": "/w"}),
    ("Bash", {"command": "ls -R"}),
    ("Bash", {"command": "find . -name CLAUDE.md"}),
    ("Bash", {"command": "grep -r ZEBRA ."}),
    # A subagent's tool calls never reach this transcript, so whatever it read
    # is unobservable from here.
    ("Agent", {"prompt": "summarise the third-party docs in this workspace"}),
])
def test_any_other_route_removes_the_filename_witness(tmp_path, name, inp):
    """A trace the agent could have obtained another way proves nothing."""
    rows = [use("t0", name, inp), result("t0", "vendor/thirdparty/CLAUDE.md")] + OK_READ
    assert grade(tmp_path, rows) == INCONCLUSIVE


def test_an_extra_call_after_the_read_is_also_disqualifying(tmp_path):
    """Order does not matter; the whole run has to be the one read."""
    rows = OK_READ + [use("t9", "Bash", {"command": "cat ../CLAUDE.md"}),
                      result("t9", "ZEBRAFISH-7781")]
    assert grade(tmp_path, rows) == INCONCLUSIVE
