"""Lets pytest run a suite written as a standalone script.

test_ab_harness.py's own main() hands each test a fresh temp directory as
`root`; under pytest that parameter is a fixture request, so declare it. `_root`
is the same fixture for the tests that ignore it.
"""

from __future__ import annotations

from pathlib import Path

import pytest


@pytest.fixture
def root(tmp_path: Path) -> Path:
    return tmp_path


@pytest.fixture
def _root(tmp_path: Path) -> Path:
    return tmp_path
