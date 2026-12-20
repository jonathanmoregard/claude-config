"""Keep the commit-status package's dependency pins equal to the root
versions its node:test suites and tsc resolve."""

import json
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
PACKAGE = REPO / "runtime" / "mcps" / "commit-status"


def test_commit_status_pins_match_the_versions_ci_tests():
    """Tests resolve the root node_modules; Nix builds from the package's own lock."""
    root = json.loads((REPO / "package.json").read_text())["devDependencies"]
    deps = json.loads((PACKAGE / "package.json").read_text())["dependencies"]
    assert {k: root.get(k) for k in deps} == deps


def test_commit_status_lock_resolves_the_pinned_versions():
    """A lock left behind after a pin bump would build other versions than CI tests."""
    deps = json.loads((PACKAGE / "package.json").read_text())["dependencies"]
    packages = json.loads((PACKAGE / "package-lock.json").read_text())["packages"]
    assert packages[""]["dependencies"] == deps
    assert {k: packages[f"node_modules/{k}"]["version"] for k in deps} == deps
