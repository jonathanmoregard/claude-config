"""Keep the building-mcp-servers template's dependency pins equal to the root
versions its node:test suite and tsc resolve."""

import json
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
TEMPLATE = REPO / "runtime" / "skills" / "building-mcp-servers" / "template" / "package.json"


def test_template_pins_match_the_versions_ci_tests():
    """Tests resolve the root node_modules; Nix builds from the template's lock."""
    root = json.loads((REPO / "package.json").read_text())["devDependencies"]
    template = json.loads(TEMPLATE.read_text())["dependencies"]
    assert {k: root.get(k) for k in template} == template
