#!/usr/bin/env python3
"""Runtime state must not default to a path inside `~/.claude`.

WHAT IT GUARDS. The projection mounts `~/.claude` read-only, so code that
defaults its state there writes nothing and fails with EROFS on the live host.
Measured against the real `claude-runtime-links.service`: appending to
`~/.claude/permission-ledger` through the projection returns "Read-only file
system". Worse, a tracked directory that accumulates writes stays a real
directory, which the links unit reports blocked rather than clobbering, so the
projection never completes for that entry at all.

Every path checked here is a DEFAULT. Each subject still honours its explicit
override, and the suite for that subject is what exercises the override; what
this file pins is where the code writes when nobody overrides it, which is the
only case the host runs.

Paths are compared as declared, without resolving symlinks. Through the
projection `~/.claude/permission-ledger` IS a symlink pointing out of
`~/.claude`, so resolving first would report a path as safe at exactly the
moment it stopped being writable.

`tests/enforced/` is the directory the required `checks` job runs whole, which
is where an invariant covering the whole runtime tree belongs.

Run:  nix shell nixpkgs#python3Packages.pytest -c pytest tests/enforced -q
"""

from __future__ import annotations

import importlib.util
import os
import re
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
LEDGER = REPO_ROOT / "runtime" / "permission-ledger"
CLAUDE_HOME = Path(os.path.expanduser("~/.claude"))


def load(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def assert_outside(value: str, subject: str) -> None:
    path = Path(os.path.expanduser(value)).absolute()
    inside = path == CLAUDE_HOME or CLAUDE_HOME in path.parents
    assert not inside, (
        f"{subject} defaults to {path}, inside {CLAUDE_HOME}. The projection "
        "mounts that read-only, so the write fails with EROFS on the host."
    )


def shell_assignment(path: Path, var: str) -> str:
    """Right-hand side of `VAR="..."`, with any `${ENV:-default}` fallback taken."""
    source = path.read_text(encoding="utf-8")
    match = re.search(rf'^{var}="([^"\n]+)"', source, re.M)
    assert match, f"no {var}= assignment found in {path}"
    raw = re.sub(r"^\$\{[A-Za-z_][A-Za-z0-9_]*:-(.*)\}$", r"\1", match.group(1))
    # The script spells ~/.claude as $CLAUDE_HOME, which expandvars cannot know.
    raw = raw.replace("$CLAUDE_HOME", os.path.join("$HOME", ".claude"))
    return os.path.expandvars(raw)


def test_hook_ledger_dir_defaults_outside_claude_home(monkeypatch):
    monkeypatch.delenv("PERMISSION_LEDGER_DIR", raising=False)
    hook = load(LEDGER / "hook.py", "pl_hook")
    assert_outside(hook.ledger_dir(), "permission-ledger hook.py ledger_dir()")


def test_ghostty_state_defaults_outside_claude_home():
    assert_outside(
        shell_assignment(
            REPO_ROOT / "runtime" / "tools" / "ghostty-mcp" / "ghostty-cycle.sh", "STATE"
        ),
        "ghostty-cycle.sh STATE",
    )
