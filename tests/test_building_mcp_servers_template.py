"""Run the node:test suite of the building-mcp-servers template under pytest,
so CI's pytest step covers it."""

import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]


def test_building_mcp_servers_template_node_suite():
    node = shutil.which("node")
    if node is None:
        pytest.fail("node is not on PATH")
    p = subprocess.run([node, "--test", "tests/ts/building-mcp-servers-template.test.mts"], cwd=REPO,
                       capture_output=True, text=True, timeout=120)
    assert p.returncode == 0, p.stdout[-4000:] + p.stderr[-2000:]
