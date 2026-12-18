"""Run the building-mcp-servers template's node:test suite under pytest, so CI's
pytest step covers it, and keep its dependency pins equal to the root versions
the suite and tsc resolve."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
TEMPLATE = REPO / "runtime" / "skills" / "building-mcp-servers" / "template" / "package.json"


def test_building_mcp_servers_template_node_suite():
    node = shutil.which("node")
    if node is None:
        pytest.fail("node is not on PATH")
    p = subprocess.run([node, "--test", "tests/ts/building-mcp-servers-template.test.mts"], cwd=REPO,
                       capture_output=True, text=True, timeout=120)
    assert p.returncode == 0, p.stdout[-4000:] + p.stderr[-2000:]


def test_template_pins_match_the_versions_ci_tests():
    """Tests resolve the root node_modules; Nix builds from the template's lock."""
    root = json.loads((REPO / "package.json").read_text())["devDependencies"]
    template = json.loads(TEMPLATE.read_text())["dependencies"]
    assert {k: root.get(k) for k in template} == template
