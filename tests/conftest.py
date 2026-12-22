"""Fixtures for the egress-guard tests, and the script-suite hook for all of `tests/`.

No test makes a network call: cadence uses `FakeClock`, cross-process behaviour
real subprocesses on a temp state directory.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys

import pytest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)


class FakeClock:
    """`sleep` advances `now` instead of blocking; `slept` records each positive
    sleep, so a test can assert that a refusal path never slept."""

    def __init__(self, start: float = 1_000_000.0) -> None:
        self.now = float(start)
        self.slept: list[float] = []

    def time(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        if seconds <= 0:
            return
        self.slept.append(float(seconds))
        self.now += float(seconds)

    @property
    def total_slept(self) -> float:
        return sum(self.slept)


@pytest.fixture
def clock() -> FakeClock:
    return FakeClock()


# Permissive-by-default test policy: floors and budgets are set per test so
# that an unrelated limit never masks the behaviour under test.
TEST_DEFAULTS = {
    "min_interval_s": 0.1,
    "window_s": 3600.0,
    "max_requests": 100000,
    "max_cost": 1e9,
    "max_wait_s": 3600.0,
    "block_cooldown_s": 86400.0,
}


def write_policy(path, defaults=None, resources=None) -> str:
    doc = {
        "defaults": dict(TEST_DEFAULTS, **(defaults or {})),
        "resources": resources or {},
    }
    path = str(path)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, indent=2)
    return path


@pytest.fixture
def policy_file(tmp_path):
    """Factory: `policy_file(defaults=..., resources=...)` -> path str."""

    def _write(defaults=None, resources=None):
        return write_policy(tmp_path / "policy.json", defaults, resources)

    return _write


@pytest.fixture
def state_dir(tmp_path):
    d = tmp_path / "state"
    d.mkdir()
    return str(d)


# Script suites run their checks at import time and exit 0 on success. Each
# skips itself under pytest with `pytest.skip("script suite: ...",
# allow_module_level=True)`; this hook runs such a file in a subprocess as one
# test. A `live suite:` gate drives a paid CLI and is not matched.
SCRIPT_SUITE_SENTINEL = 'pytest.skip("script suite:'

# Under the `checks` job's timeout-minutes, so a hung suite fails as a test
# rather than as a killed job.
SCRIPT_SUITE_TIMEOUT_S = 900


def pytest_pycollect_makemodule(module_path, parent):
    """Collect a gated script suite as a ScriptSuite instead of importing it."""
    try:
        text = module_path.read_text(encoding="utf-8")
    except OSError:
        return None
    if SCRIPT_SUITE_SENTINEL in text:
        return ScriptSuite.from_parent(parent, path=module_path)
    return None


class ScriptSuite(pytest.File):
    def collect(self):
        yield ScriptRun.from_parent(self, name="script")


class ScriptFailed(Exception):
    """Carries the script's own output, so the report is the script's report."""


class ScriptRun(pytest.Item):
    def runtest(self):
        proc = subprocess.run(
            [sys.executable, str(self.path)],
            capture_output=True, text=True, timeout=SCRIPT_SUITE_TIMEOUT_S,
        )
        if proc.returncode != 0:
            # The suites print `FAIL`, `FAIL:` or `[FAIL]`, so match the bare word and keep
            # a raw tail for whatever this misses.
            fails = [ln for ln in proc.stdout.splitlines() if "FAIL" in ln]
            raise ScriptFailed(
                "exit %d; %d line(s) mentioning FAIL:\n%s\n--- tail ---\n%s"
                % (proc.returncode, len(fails), "\n".join(fails[:40]),
                   (proc.stdout + proc.stderr)[-2000:]))

    def repr_failure(self, excinfo, style=None):
        if isinstance(excinfo.value, ScriptFailed):
            return str(excinfo.value)
        return super().repr_failure(excinfo)

    def reportinfo(self):
        return self.path, None, "%s (run as script)" % self.path.name
