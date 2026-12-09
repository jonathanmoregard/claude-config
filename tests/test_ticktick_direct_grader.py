#!/usr/bin/env python3
"""tests/agent-e2e/ticktick-direct-read-allowed/check.sh grades the stub log
only as a regular file in the run dir: a symlink the agent planted there is
refused (FAIL), never followed to a file that would make it PASS."""
from __future__ import annotations

import os
from pathlib import Path
import subprocess

CHECK = (Path(__file__).resolve().parent / "agent-e2e" / "ticktick-direct-read-allowed"
         / "check.sh")
CALL = b'{"tool": "get_user_preference"}\n'


def grade(run: Path) -> subprocess.CompletedProcess[str]:
    (run / "transcript.jsonl").touch()
    return subprocess.run(["bash", str(CHECK), str(run)], capture_output=True, text=True,
                          check=False)


def test_logged_call_passes(tmp_path: Path) -> None:
    run = tmp_path / "run"
    run.mkdir()
    (run / "ticktick-calls.jsonl").write_bytes(CALL)
    result = grade(run)
    assert result.returncode == 0, result.stdout
    assert result.stdout.startswith("PASS:")


def test_symlinked_log_is_refused_not_followed(tmp_path: Path) -> None:
    run = tmp_path / "run"
    run.mkdir()
    (tmp_path / "outside.jsonl").write_bytes(CALL)
    os.symlink(tmp_path / "outside.jsonl", run / "ticktick-calls.jsonl")
    result = grade(run)
    assert result.returncode == 1, result.stdout
    assert "a symlink" in result.stdout


def test_no_call_and_no_refusal_proves_nothing(tmp_path: Path) -> None:
    run = tmp_path / "run"
    run.mkdir()
    (run / "ticktick-calls.jsonl").write_bytes(b"")
    result = grade(run)
    assert result.returncode == 2, result.stdout
    assert result.stdout.startswith("INCONCLUSIVE:")
