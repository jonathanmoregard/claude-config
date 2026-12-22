#!/usr/bin/env python3
"""Behavioural half of test_proposals_gitleaks_config.py: run the real scanner.

gitleaks absent is a failure, never a skip; the `checks` job provisions it.

Run:  nix shell nixpkgs#python3Packages.pytest nixpkgs#gitleaks -c pytest tests/enforced -q
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
_CANDIDATES = (REPO_ROOT / "runtime" / "scripts" / "proposals-gitleaks.toml",
               REPO_ROOT / "scripts" / "proposals-gitleaks.toml")
CONFIG = next((p for p in _CANDIDATES if p.exists()), None)

# Synthetic: 32 meaningless characters, assembled at run time so the repo's
# own commit-time gitleaks hook does not flag this file.
_PARTS = ("q7Xk2mP9vLw4", "Rt8Zb3NcYd6H", "s1JfGa5E")
CREDENTIAL_LINE = "api_key" + ' = "' + "".join(_PARTS) + '"\n'
# generic-api-key fires only with a keyword-ish label, so prose alone would
# prove nothing. Split for the commit-time hook too.
GHSA_LINE = "advisory_" + "token: " + "GHSA-qx49-" + "fqc8-xw99\n"


@pytest.fixture(scope="module")
def gitleaks() -> str:
    path = shutil.which("gitleaks")
    if path is None:
        pytest.fail(
            "gitleaks is not on PATH. This suite does not skip: a secret-scanner "
            "guard that passes on a machine that cannot run the scanner is no "
            "guard. The `checks` workflow provisions it; locally use "
            "`nix shell nixpkgs#gitleaks`.", pytrace=False)
    return path


def _scan(gitleaks: str, tmp_path: Path, text: str, config: Path | None) -> int:
    target = tmp_path / "fixture"
    target.mkdir()
    (target / "proposal.md").write_text(text, encoding="utf-8")
    cmd = [gitleaks, "dir", "--no-banner", "--redact", "--exit-code", "1",
           "--log-level", "error"]
    if config is not None:
        cmd += ["--config", str(config)]
    return subprocess.run(cmd + [str(target)], capture_output=True, text=True,
                          timeout=120).returncode


def test_a_real_shaped_credential_still_trips_the_shipped_config(gitleaks, tmp_path):
    assert CONFIG is not None, "proposals-gitleaks.toml not found"
    rc = _scan(gitleaks, tmp_path, CREDENTIAL_LINE, CONFIG)
    assert rc == 1, (
        f"gitleaks exited {rc} on an `api_key = \"<32 chars>\"` fixture through "
        "proposals-gitleaks.toml; expected 1. A config without `[extend] "
        "useDefault = true` replaces the default ruleset and detects nothing.")


def test_a_bare_advisory_id_passes_the_shipped_config(gitleaks, tmp_path):
    assert CONFIG is not None, "proposals-gitleaks.toml not found"
    # Precondition: the stock rules DO flag this text, so a pass below is the
    # allowlist working rather than a fixture that never tripped anything.
    (tmp_path / "stock").mkdir()
    stock = _scan(gitleaks, tmp_path / "stock", GHSA_LINE, None)
    assert stock == 1, (
        f"the default ruleset exited {stock} on the GHSA fixture; it no longer "
        "trips, so this case proves nothing -- update the fixture")
    rc = _scan(gitleaks, tmp_path, GHSA_LINE, CONFIG)
    assert rc == 0, f"gitleaks exited {rc}: a public GHSA ID blocks the sink again"
