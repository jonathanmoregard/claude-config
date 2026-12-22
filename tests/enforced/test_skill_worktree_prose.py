#!/usr/bin/env python3
"""Agent-facing prose must not tell an agent to branch off shared local main.

A new branch is based on `origin/main` (or `origin/master`) after a fetch; a
skill saying `git worktree add -b feat/<slug> main` produces the wrong branch
every time. Scripts are checked by `tests/test_worktree_policy.sh`.

Run:  nix shell nixpkgs#python3Packages.pytest -c pytest tests/enforced -q
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]

# `-b <branch> main` with a bare `main`/`master` start point. `origin/main`
# does not match because `/` precedes the word.
STALE_BASE = re.compile(r"-b\s+\S+\s+(main|master)\b")


def agent_prose() -> list[Path]:
    """Every instruction file an agent loads out of the projection."""
    paths = sorted((REPO_ROOT / "runtime" / "skills").glob("*/SKILL.md"))
    for extra in ["CLAUDE.md"]:
        candidate = REPO_ROOT / "runtime" / extra
        if candidate.is_file():
            paths.append(candidate)
    return paths


def test_there_is_prose_to_check():
    """A glob that matches nothing passes every assertion."""
    paths = agent_prose()
    assert len(paths) > 10, [str(p.relative_to(REPO_ROOT)) for p in paths]


@pytest.mark.parametrize("relative", [
    str(p.relative_to(REPO_ROOT)) for p in agent_prose()
])
def test_no_skill_bases_a_worktree_on_shared_local_main(relative):
    path = REPO_ROOT / relative
    # Symlinks into vendor/ are somebody else's prose; an uninitialised
    # submodule makes them dangling, which is not this suite's business.
    if path.is_symlink() and not path.exists():
        pytest.skip(f"{relative} is a dangling symlink (submodule not initialised)")
    offenders = [
        f"{n}: {line.strip()}"
        for n, line in enumerate(path.read_text().splitlines(), 1)
        if STALE_BASE.search(line)
    ]
    assert not offenders, (
        f"{relative} tells an agent to base a new branch on the shared local "
        "branch instead of origin/<default> after a fetch:\n  "
        + "\n  ".join(offenders)
    )
