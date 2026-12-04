"""Run the node:test suite of runtime/scripts/coderabbit-round.mts under pytest,
so the repository's one test command (and CI's pytest step) covers it."""

import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]


def test_coderabbit_round_node_suite():
    node = shutil.which("node")
    if node is None:
        pytest.fail("node is not on PATH")
    p = subprocess.run([node, "--test", "tests/ts/coderabbit-round.test.mts"], cwd=REPO,
                       capture_output=True, text=True, timeout=300)
    assert p.returncode == 0, p.stdout[-4000:] + p.stderr[-2000:]
