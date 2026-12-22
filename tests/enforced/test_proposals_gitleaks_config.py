#!/usr/bin/env python3
"""The proposals sink's gitleaks config must extend the ruleset, not replace it.

The pusher passes it so public GHSA advisory IDs do not block a push. Without
`[extend] useDefault = true` gitleaks replaces the default ruleset with it and
scans for nothing, while every signal stays clean.

Run:  nix shell nixpkgs#python3Packages.pytest -c pytest tests/enforced -q
"""

from __future__ import annotations

import re
import tomllib
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]

# Either layout: under runtime/ or at the root.
_CANDIDATES = (REPO_ROOT / "runtime" / "scripts" / "proposals-gitleaks.toml",
               REPO_ROOT / "scripts" / "proposals-gitleaks.toml")
CONFIG = next((p for p in _CANDIDATES if p.exists()), None)

_PUSHER_CANDIDATES = (REPO_ROOT / "runtime" / "scripts" / "claude-proposals-push.sh",
                      REPO_ROOT / "scripts" / "claude-proposals-push.sh")
PUSHER = next((p for p in _PUSHER_CANDIDATES if p.exists()), None)


def test_the_config_is_where_the_pusher_looks_for_it():
    assert CONFIG is not None, (
        "no proposals-gitleaks.toml in runtime/scripts/ or scripts/; "
        "claude-proposals-push.sh refuses to scan without it")


def test_the_default_ruleset_is_extended_not_replaced():
    doc = tomllib.loads(CONFIG.read_text(encoding="utf-8"))
    assert doc.get("extend", {}).get("useDefault") is True, (
        "proposals-gitleaks.toml must set `[extend] useDefault = true`. Without "
        "it gitleaks replaces the default ruleset rather than extending it, and "
        "the sink scan detects nothing at all -- a real credential in a proposal "
        "would be pushed to GitHub with the gate reporting clean.")


def test_the_config_defines_no_rules_of_its_own():
    doc = tomllib.loads(CONFIG.read_text(encoding="utf-8"))
    assert "rules" not in doc, (
        "proposals-gitleaks.toml defines its own rules; it is meant to extend "
        "the default ruleset with allowlists only")


def test_every_allowlist_regex_is_anchored():
    """gitleaks matches an unanchored allowlist regex as a substring of the secret."""
    doc = tomllib.loads(CONFIG.read_text(encoding="utf-8"))
    unanchored = []
    for entry in doc.get("allowlists", []):
        for pattern in entry.get("regexes", []):
            if not (pattern.startswith("^") and pattern.endswith("$")):
                unanchored.append(pattern)
    assert not unanchored, (
        "these allowlist regexes are not anchored with ^...$, so they match a "
        "substring of the detected secret:\n  " + "\n  ".join(unanchored))


def test_the_allowlist_admits_a_real_advisory_id_and_nothing_longer():
    doc = tomllib.loads(CONFIG.read_text(encoding="utf-8"))
    patterns = [re.compile(p) for entry in doc.get("allowlists", [])
                for p in entry.get("regexes", [])]

    def allowed(secret: str) -> bool:
        return any(p.search(secret) for p in patterns)

    assert allowed("GHSA-qx49-fqc8-xw99")
    assert allowed("GHSA-6qxp-vccf-f47h")
    # A credential is not excused by sitting next to the shape.
    assert not allowed("GHSA-qx49-fqc8-xw99-and-a-real-token-aBcD1234")
    assert not allowed("xGHSA-qx49-fqc8-xw99")
    # Wrong shape: too few groups, and a vowel GHSA's alphabet excludes.
    assert not allowed("GHSA-qx49-fqc8")
    assert not allowed("GHSA-qx49-fqc8-xwae")


def test_the_pusher_passes_the_config_to_every_scan():
    """Asserted on the text, because running the pusher means pushing. Both scans
    go through its one `scan()` helper."""
    body = PUSHER.read_text(encoding="utf-8")
    # The leading token, so the `[ -z "$GITLEAKS_BIN" ]` availability guards are
    # not counted as calls.
    invocations = [line for line in body.splitlines()
                   if line.lstrip().startswith('"$GITLEAKS_BIN"')]
    assert invocations, "no gitleaks invocation found in the pusher"
    assert len(invocations) == 1, (
        "more than one gitleaks invocation; each needs --config, so this test "
        "needs updating rather than the extra call left unchecked:\n  "
        + "\n  ".join(invocations))
    assert "--config" in body, "the pusher never passes --config"
    assert 'GITLEAKS_CONFIG' in body, (
        "the pusher does not reference GITLEAKS_CONFIG")


def test_the_commit_carries_the_config_to_the_global_hook():
    """The global pre-commit hook runs `gitleaks git --staged` without `--config`,
    so the commit carries `GITLEAKS_CONFIG=...`; the hook still runs, with the full
    default ruleset. Asserted on the text, because exercising it means committing.
    """
    body = PUSHER.read_text(encoding="utf-8")
    commits = [line for line in body.splitlines()
               if "git commit" in line and not line.lstrip().startswith("#")]
    assert commits, "no git commit invocation found in the pusher"
    unscoped = [line for line in commits if "GITLEAKS_CONFIG" not in line]
    assert not unscoped, (
        "these commit without passing GITLEAKS_CONFIG, so the global "
        "pre-commit hook will scan with the stock ruleset and re-block the "
        "advisory IDs this sink's config allowlists:\n  "
        + "\n  ".join(line.strip()[:80] for line in unscoped))
    # Code only: the script's comments discuss `--no-verify`.
    code = [line for line in body.splitlines()
            if not line.lstrip().startswith("#")]
    bypassing = [line for line in code if "--no-verify" in line]
    assert not bypassing, (
        "the pusher skips the global hook instead of giving it the right "
        "config; the hook must still run:\n  "
        + "\n  ".join(line.strip()[:80] for line in bypassing))


def test_the_pusher_refuses_when_the_config_is_unreadable():
    """Fail closed, and legibly: a missing `--config` file makes gitleaks exit
    nonzero with no findings, which reads as a scanner crash."""
    body = PUSHER.read_text(encoding="utf-8")
    assert '[ ! -r "$GITLEAKS_CONFIG" ]' in body, (
        "the pusher does not check that the gitleaks config is readable before "
        "scanning")
