"""The TypeScript reading-order lint (`reading-order-ts.mts`): its own tests, and its ratchet over this repository.

Both run under node, after `npm ci`, which CI's TypeScript step does before pytest.
"""

import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent


def test_the_lint_rules_hold():
    result = _node("--test", str(HERE / "reading-order-ts.test.mts"))
    assert result.returncode == 0, result.stdout + result.stderr


def test_every_typescript_count_sits_at_its_ceiling():
    result = _node(str(HERE / "reading-order-ts.mts"))
    assert result.returncode == 0, result.stdout + result.stderr


def _node(*args: str) -> subprocess.CompletedProcess[str]:
    node = shutil.which("node")
    if node is None or not (ROOT / "node_modules" / "@ts-morph" / "common").is_dir():
        if os.environ.get("CI"):
            pytest.fail("node and `npm ci` must run before this test in CI")
        pytest.skip("needs node and `npm ci`")
    return subprocess.run([node, *args], cwd=ROOT, capture_output=True, text=True, timeout=600)
