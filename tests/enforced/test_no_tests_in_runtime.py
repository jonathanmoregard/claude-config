#!/usr/bin/env python3
"""No test code inside `runtime/`, because `runtime/` is what becomes live.

`scripts/runtime-layout.py` decides per top-level entry, so a `tests/` nested
inside a projected component reaches `~/.claude`. The check is a name
heuristic: fix a miss by moving the file under `tests/`, not by growing the
regex.

Run:  nix shell nixpkgs#python3Packages.pytest -c pytest tests/enforced -q
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]

RESERVED_DIRS = {"tests", "test", "fixtures"}

TEST_FILENAME = re.compile(
    r"""^test[_-].+\.(py|sh)$      # test_hook.py, test-compact-reinject.sh
      | ^.+[_-]test\.(py|sh)$      # codex-advise-test.sh, foo_test.py
      | ^conftest\.py$
      | ^.+\.test\.[^.]+$          # foo.test.ts
    """,
    re.VERBOSE,
)

# Exceptions, each with its reason here: the file is not test code despite
# its shape, never that moving it is inconvenient.
ALLOWED: set[str] = set()


def tracked_runtime_paths() -> list[Path]:
    result = subprocess.run(
        ["git", "-C", str(REPO_ROOT), "ls-files", "runtime"],
        capture_output=True, text=True, check=True,
    )
    return [Path(line) for line in result.stdout.splitlines() if line]


def is_test_path(path: Path) -> bool:
    if path.as_posix() in ALLOWED:
        return False
    return bool(RESERVED_DIRS.intersection(path.parts[:-1])
                or TEST_FILENAME.match(path.name))


def offenders() -> list[str]:
    return sorted(p.as_posix() for p in tracked_runtime_paths() if is_test_path(p))


def test_runtime_holds_no_test_code():
    # "Found nothing" and "scanned nothing" must not look alike: `git ls-files
    # runtime` is also empty for an untracked tree or a REPO_ROOT that resolved
    # elsewhere.
    scanned = tracked_runtime_paths()
    assert len(scanned) > 100, (
        f"only {len(scanned)} tracked path(s) under runtime/ from "
        f"{REPO_ROOT} -- the scan did not reach the tree, so a clean result "
        "here would mean nothing"
    )
    found = offenders()
    assert not found, (
        f"{len(found)} test file(s) tracked under runtime/, which the projection "
        "carries into ~/.claude:\n  " + "\n  ".join(found)
    )


def test_the_heuristic_still_recognises_the_shapes_it_is_for():
    for flagged in (
        "runtime/permission-ledger/test_hook.py",
        "runtime/skills/orchestrate/hooks/test-compact-reinject.sh",
        "runtime/skills/x/scripts/codex-advise-test.sh",
        "runtime/tools/ai-router/conftest.py",
        "runtime/mcps/x/server.test.ts",
        "runtime/skills/x/tests/anything.py",      # by directory, any name
        "runtime/tools/x/fixtures/sample.json",
    ):
        assert is_test_path(Path(flagged)), f"guard stopped flagging {flagged}"
    for kept in (
        "runtime/permission-ledger/hook.py",
        "runtime/scripts/agent-e2e/agent_e2e.py",
        "runtime/skills/advice-refine-test-loop/scripts/deterministic-gate.sh",
        # Live skills whose own names carry a reserved word: a directory
        # component has to BE one, not merely contain one.
        "runtime/skills/advice-refine-test-loop/SKILL.md",
        "runtime/skills/ab-testing-prompt-changes/ab_harness.py",
    ):
        assert not is_test_path(Path(kept)), f"guard now flags {kept}"
