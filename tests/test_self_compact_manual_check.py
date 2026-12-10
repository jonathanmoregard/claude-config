"""tests/agent-e2e/self-compact-manual/check.sh grades the Write call only when it succeeded.

When the sandbox keeps the file off disk, check.sh falls back to the agent's
Write call; a Write whose tool_result is an error wrote nothing and must not pass.

Run: nix shell nixpkgs#python3Packages.pytest -c pytest -q tests/test_self_compact_manual_check.py
"""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

CHECK = Path(__file__).resolve().parents[1] / "tests" / "agent-e2e" / "self-compact-manual" / "check.sh"
TARGET = "/home/u/.local/state/claude-tasks/work/mission.md"
CONTENT = "## Done\n- a\n## Next\n- b\n## Blocked\n- none\n## Open questions\n- none\n## State on disk\n- c\n"


def transcript(run: Path, *, is_error: bool) -> None:
    events = [
        {"type": "assistant", "message": {"content": [
            {"type": "tool_use", "id": "toolu_1", "name": "Write",
             "input": {"file_path": TARGET, "content": CONTENT}}]}},
        {"type": "user", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "toolu_1", "is_error": is_error,
             "content": "denied" if is_error else "File created successfully"}]}},
    ]
    (run / "transcript.jsonl").write_text("".join(json.dumps(e) + "\n" for e in events))


@pytest.mark.parametrize(("is_error", "rc"), [(False, 0), (True, 1)])
def test_the_write_fallback_counts_only_a_successful_write(
        tmp_path: Path, is_error: bool, rc: int) -> None:
    transcript(tmp_path, is_error=is_error)
    r = subprocess.run(["bash", str(CHECK), str(tmp_path)], check=False,
                       capture_output=True, text=True, timeout=30)
    assert r.returncode == rc, r.stdout + r.stderr
