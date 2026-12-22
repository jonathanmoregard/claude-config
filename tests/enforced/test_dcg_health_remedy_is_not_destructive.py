#!/usr/bin/env python3
"""A guard-health announcement must never tell the operator to delete a config
it has not proved is the bootstrap seed.

Only a live dcg reading showing the seed (nixos-config's home/dcg-fallback.toml)
identifies the file at dcg's user-layer path; in every other state it is usually
the operator's own rule list.

Run:  nix shell nixpkgs#python3Packages.pytest -c pytest tests/enforced -q
"""

from __future__ import annotations

import importlib.util
import re
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
_CANDIDATES = (REPO_ROOT / "runtime" / "hooks" / "bash-guard-health.py",
               REPO_ROOT / "hooks" / "bash-guard-health.py")
HOOK = next((p for p in _CANDIDATES if p.exists()), None)

# `rm`, or a redirect onto a dcg config path. The class must span dots:
# `[^.]` cannot match `rm ~/.claude/dcg.toml`. Backtick and newline bound a
# command inside these strings.
_DESTRUCTIVE = re.compile(
    r"(\brm\b[^`\n]{0,40}dcg\.toml"
    r"|>\s*~?[\w./-]*dcg\.toml)",
    re.I)


@pytest.fixture(scope="module")
def hook():
    assert HOOK is not None, "bash-guard-health.py not found"
    spec = importlib.util.spec_from_file_location("bgh", HOOK)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _faults_for(hook, answer, *, cfg_body: str, marker_state: str = "absent",
                marker_doc: dict | None = None, tmp_path: Path):
    """Drive `_dcg_rule_set_faults` with a stubbed loader answer."""
    cfg = tmp_path / "config.toml"
    cfg.write_text(cfg_body, encoding="utf-8")
    original = hook._run_dcg_config
    hook._run_dcg_config = lambda _path: answer
    try:
        return hook._dcg_rule_set_faults(
            dcg_path="/usr/bin/dcg", cfg_path=str(cfg),
            marker_path=str(tmp_path / "absent-marker.json"),
            marker_state=marker_state, marker_doc=marker_doc or {})
    finally:
        hook._run_dcg_config = original


# A hand-written config: no fallback sentinel anywhere in it.
_OPERATORS_OWN = (
    "[general]\nverbose = false\n\n"
    "[[overrides.block]]\n"
    "pattern = '''adb uninstall'''\n"
    "reason = \"my own rule\"\n"
)

_LOADER_FAILURE_ANSWERS = {
    "loader unreachable": ("unusable", "`dcg config` could not be invoked"),
    "user layer failed to parse": ("json", {"config_sources": [
        {"level": "user", "authority": "full", "status": "parse-error",
         "detail": "expected '=' at line 6"}]}),
    "no full-authority layer at all": ("json", {"config_sources": [
        {"level": "system", "authority": "advisory", "status": "loaded"}]}),
    "loaded, but no tracked rule class covered": ("json", {"config_sources": [
        {"level": "user", "authority": "full", "status": "loaded"}],
        "overrides": {"block": [
            {"pattern": "nothing-matching-any-probe", "reason": "mine"}]}}),
    "text-format dcg, user layer not loaded": ("text", [
        ("user", "/home/x/.config/dcg/config.toml", "error", "bad toml")]),
}


@pytest.mark.parametrize("label", sorted(_LOADER_FAILURE_ANSWERS))
def test_an_unidentified_config_is_never_told_to_be_deleted(hook, label,
                                                            tmp_path):
    faults = _faults_for(hook, _LOADER_FAILURE_ANSWERS[label],
                         cfg_body=_OPERATORS_OWN, tmp_path=tmp_path)
    for _severity, text in faults:
        hit = _DESTRUCTIVE.search(text)
        assert not hit, (
            f"the {label!r} announcement tells the operator to destroy a dcg "
            f"config this check never identified as the bootstrap seed "
            f"({hit.group(0)!r}). In this state the file is their own rule "
            "list. Point them at repairing it, not at removing it.")


def test_a_marker_alone_does_not_license_touching_the_file(hook, tmp_path):
    """The marker is a snapshot from the last activation and can go stale, so it
    cannot authorise a write to the file it describes."""
    faults = _faults_for(
        hook, ("unusable", "`dcg config` did not answer within 5.0s"),
        cfg_body=_OPERATORS_OWN, marker_state="fallback",
        marker_doc={"observed_at": "2026-10-29T08:14:03Z",
                    "target": "/home/x/.claude/dcg.toml"},
        tmp_path=tmp_path)
    assert faults, "a silent loader must still be announced"
    for _severity, text in faults:
        hit = _DESTRUCTIVE.search(text)
        assert not hit, (
            "an unconfirmed marker produced a destructive instruction "
            f"({hit.group(0)!r}); the loader could not be asked, so nothing "
            "here knows what that file is")


def test_a_confirmed_seed_is_moved_aside_rather_than_deleted(hook, tmp_path):
    """Identity with the seed is inferred, one signal from a shape match rather
    than a hash, so a move keeps a wrong inference recoverable."""
    faults = _faults_for(
        hook, ("text", [("user", "/home/x/.config/dcg/config.toml",
                         "loaded", "")]),
        cfg_body=_OPERATORS_OWN + f'\n# {hook.FALLBACK_SENTINEL}\n',
        tmp_path=tmp_path)
    assert faults, "a live fallback reading must be announced"
    text = " ".join(t for _s, t in faults)
    assert hook.FALLBACK_SENTINEL in text or "seed" in text.lower(), (
        "the confirmed-seed branch did not fire; this test is no longer "
        "exercising what it claims")
    hit = _DESTRUCTIVE.search(text)
    assert not hit, (
        f"even a confirmed seed is destroyed rather than moved ({hit.group(0)!r})")
    assert "mv " in text, (
        "the confirmed-seed remedy should move the file aside, so a wrong "
        "inference stays recoverable")


def test_the_seed_remedy_checks_the_projection_before_moving_anything(hook):
    """A bind mount whose source directory was replaced stays `mountpoint`-green
    while serving nothing; moving the seed then leaves no user layer."""
    steps = hook._SEED_COLLISION_STEPS
    assert "runtime/dcg.toml" in steps, (
        "the seed remedy never has the operator check the projected file")
    assert steps.index("runtime/dcg.toml") < steps.index("mv "), (
        "the seed remedy moves the seed aside before checking that the "
        "projection serves a replacement")
    assert "systemd-escape" in steps, (
        "the seed remedy does not derive the mount unit's name. A dead bind "
        "source is re-bound by its own per-path .mount unit and by nothing "
        "else, and that unit's name is escaped, so the remedy has to compute "
        "it rather than print one")


@pytest.mark.parametrize("which", ["_SEED_COLLISION_STEPS",
                                   "_LOADER_FAILURE_STEPS"])
def test_every_unit_a_remedy_names_is_spelled_like_a_unit(hook, which):
    """A literal unit token must carry its suffix or be a shell expansion: a bare
    `foo` means `foo.service`, the wrong kind for a per-path `.mount` unit."""
    import re

    steps = getattr(hook, which)
    _SUFFIXES = (".service", ".mount", ".timer", ".path", ".socket", ".target")
    bad = []
    # Tokens after a systemctl verb, up to the end of the backticked command.
    for match in re.finditer(
            r"systemctl\s+(?:status|restart|start|stop|reload)\s+([^`]+)",
            steps):
        args = match.group(1)
        # Drop shell expansions before splitting: a command substitution holds
        # spaces, so its tail would look like a bare unit name.
        args = re.sub(r'"?\$\([^)]*\)"?', " ", args)
        args = re.sub(r'"?\$\{?\w+\}?"?', " ", args)
        for token in args.split():
            if token.startswith("-"):
                continue
            if token.endswith(_SUFFIXES):
                continue
            bad.append(token)
    assert not bad, (
        f"{which} names these as systemd units, with no unit suffix and no "
        f"derivation: {bad}. Either spell the unit in full, or compute it "
        "(`systemd-escape --path --suffix=mount <path>`). A module filename "
        "is not a unit.")
