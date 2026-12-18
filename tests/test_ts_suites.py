"""Run every node:test suite under tests/ts/ under pytest, so CI's pytest step
covers each TypeScript helper and MCP server without a wrapper per file."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
SUITES = sorted(p.relative_to(REPO).as_posix() for p in (REPO / "tests" / "ts").glob("*.test.mts"))
TEMPLATE = REPO / "runtime" / "skills" / "building-mcp-servers" / "template" / "package.json"


@pytest.mark.parametrize("suite", SUITES)
def test_node_suite(suite):
    node = shutil.which("node")
    if node is None:
        pytest.fail("node is not on PATH")
    p = subprocess.run([node, "--test", suite], cwd=REPO, capture_output=True, text=True, timeout=300)
    assert p.returncode == 0, p.stdout[-4000:] + p.stderr[-2000:]


def test_template_pins_match_the_versions_ci_tests():
    """Tests resolve the root node_modules; Nix builds from the template's lock."""
    root = json.loads((REPO / "package.json").read_text())["devDependencies"]
    template = json.loads(TEMPLATE.read_text())["dependencies"]
    assert {k: root.get(k) for k in template} == template
