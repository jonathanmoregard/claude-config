#!/usr/bin/env python3
"""Pins the runtime/dev partition that `scripts/runtime-layout.py` decides.

The script refuses an entry it does not recognise, so a new top-level entry
cannot default into the projected set.

Run:  nix shell nixpkgs#python3Packages.pytest -c pytest tests/enforced -q
"""

from __future__ import annotations

import importlib.util
import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]

# Either layout: `scripts/` under `runtime/` or at the root.
_CANDIDATES = (REPO_ROOT / "runtime" / "scripts" / "runtime-layout.py",
               REPO_ROOT / "scripts" / "runtime-layout.py")
SCRIPT = next((p for p in _CANDIDATES if p.exists()), _CANDIDATES[0])


def load():
    spec = importlib.util.spec_from_file_location("runtime_layout", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


layout = load()


def run(root: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, str(SCRIPT), "--repo-root", str(root), *args],
                          capture_output=True, text=True)


def make_repo(root: Path, files: dict[str, str],
              links: dict[str, str] | None = None) -> Path:
    for rel, body in files.items():
        target = root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(body)
    for rel, dest in (links or {}).items():
        target = root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.symlink_to(dest)
    subprocess.run(["git", "init", "-q"], cwd=root, check=True)
    subprocess.run(["git", "add", "-A"], cwd=root, check=True)
    return root


def test_every_tracked_entry_is_classified():
    _, _, _, unclassified = layout.classify(REPO_ROOT)
    assert not unclassified, (
        "classify these in scripts/runtime-layout.py: " + ", ".join(unclassified))


def test_the_tiers_do_not_overlap():
    projected, dev_only, root_only = (set(layout.PROJECTED), set(layout.DEV_ONLY),
                                      set(layout.ROOT_ONLY))
    assert not projected & dev_only
    assert not projected & root_only
    assert not dev_only & root_only


def test_the_dev_trees_this_mission_is_about_are_dev_only():
    for tree in ("tests", "docs", "experiments", "research"):
        assert tree in layout.DEV_ONLY
        assert tree not in layout.PROJECTED


def test_nothing_is_misplaced_in_this_tree():
    assert layout.misplaced(REPO_ROOT) == []


def test_no_name_is_tracked_both_at_the_root_and_in_runtime():
    """Entries are keyed by name, so the runtime/ one would mask the root one."""
    files = subprocess.run(["git", "ls-files"], cwd=REPO_ROOT, capture_output=True,
                           text=True, check=True).stdout.splitlines()
    in_runtime = {f.split("/")[1] for f in files if f.startswith("runtime/")}
    at_root = {f.split("/")[0] for f in files if not f.startswith("runtime/")}
    assert in_runtime & at_root == set()


def test_no_dev_tree_file_joins_the_repo_root_to_a_moved_entry():
    names = "|".join(re.escape(entry) for entry in
                     sorted(layout.PROJECTED, key=len, reverse=True))
    pattern = re.compile(
        rf'(?:parents\[\d\]|parent\.parent)\s*/\s*"({names})"'
        rf'|(?:ROOT|REPO|REPO_ROOT|root|repo_root)\s*/\s*"({names})"'
        rf'|\$\{{?(?:ROOT|REPO|REPO_ROOT)\}}?/({names})(?:/|\b)')
    tracked = subprocess.run(
        ["git", "ls-files", *layout.DEV_ONLY], cwd=REPO_ROOT,
        capture_output=True, text=True, check=True).stdout.split()
    stale = []
    for rel in tracked:
        if rel.endswith(".md"):
            continue  # prose and recorded transcripts, not executed
        try:
            body = (REPO_ROOT / rel).read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        lines = body.splitlines()
        for index, line in enumerate(lines):
            if not pattern.search(line):
                continue
            # The both-location idiom puts the root spelling beside the runtime one (a
            # tuple of candidates, or a `test -d` override on the next line).
            window = "\n".join(lines[max(0, index - 2):index + 3]).lower()
            if "runtime" in window or "src_scripts" in window:
                continue
            stale.append(f"{rel}:{index + 1}: {line.strip()[:70]}")
    assert not stale, (
        "these build a path from the repository root to an entry that moved "
        "under runtime/:\n  " + "\n  ".join(stale))


def test_no_runtime_script_reaches_a_sibling_through_the_repo_root():
    """Shell only: under runtime/, a Python `parents[1]` is the runtime base and
    correct even when named REPO_ROOT, which a regex cannot tell apart."""
    projected = "|".join(re.escape(entry) for entry in
                         sorted(layout.PROJECTED, key=len, reverse=True))
    # `$repo/runtime/...` does not match: `runtime` is not a projected entry.
    pattern = re.compile(
        rf'\$\{{?(?:repo|REPO|repo_root|REPO_ROOT|root|ROOT)\}}?/({projected})(?:/|\b)')
    tracked = subprocess.run(
        ["git", "ls-files", "runtime"], cwd=REPO_ROOT,
        capture_output=True, text=True, check=True).stdout.split()
    stale = []
    for rel in tracked:
        if rel.endswith(".md"):
            continue
        try:
            body = (REPO_ROOT / rel).read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for index, line in enumerate(body.splitlines()):
            if line.lstrip().startswith("#"):
                continue
            if pattern.search(line):
                stale.append(f"{rel}:{index + 1}: {line.strip()[:70]}")
    assert not stale, (
        "these are inside runtime/ but build a path to a projected entry via "
        "the repository root; resolve it beside the script instead "
        "(e.g. \"$script_dir/<name>\"):\n  " + "\n  ".join(stale))


def test_the_workflow_only_runs_paths_that_exist():
    workflow = (REPO_ROOT / ".github" / "workflows" / "checks.yml").read_text()
    referenced = set(re.findall(
        r"(?:python3|bash|python3 -m pytest)\s+(?:-m pytest\s+)?"
        r"([A-Za-z0-9_][A-Za-z0-9_./-]*\.(?:py|sh)|tests/[A-Za-z0-9_./-]+)",
        workflow))
    assert referenced, "parsed no paths out of the workflow -- the regex rotted"
    missing = sorted(p for p in referenced if not (REPO_ROOT / p).exists())
    assert not missing, f"the workflow runs paths that do not exist: {missing}"


def test_a_dangling_link_inside_the_projection_fails_verify(tmp_path):
    """A dangling skill silently stops loading."""
    root = make_repo(tmp_path, {"runtime/hooks/guard.py": "pass\n"},
                     {"runtime/skills/ghost": "../hooks/missing"})
    proc = run(root, "--verify")
    assert proc.returncode == 1
    assert "dangles" in proc.stderr, proc.stderr


def test_an_unverifiable_link_is_named_rather_than_passed(tmp_path):
    """`git worktree add` does not initialise submodules, so vendored targets are
    often empty: counted, not claimed."""
    root = make_repo(tmp_path, {"runtime/hooks/guard.py": "pass\n"},
                     {"runtime/skills/x": "../../vendor/superpowers/skills/x"})
    proc = run(root, "--verify")
    assert proc.returncode == 0
    assert "not checkable here" in proc.stdout
    assert "unchecked:" in proc.stdout
    assert "no unresolvable symlink" not in proc.stdout


def test_the_live_farm_retargets_without_leaving_runtime():
    """Every tracked symlink resolves somewhere the mounted view can reach."""
    proc = run(REPO_ROOT, "--verify")
    assert proc.returncode == 0, proc.stderr


def test_an_unclassified_entry_stops_everything(tmp_path):
    root = make_repo(tmp_path, {
        "runtime/hooks/guard.py": "pass\n",
        "tests/test_x.py": "def test_x():\n    assert True\n",
        "surprise/new.py": "pass\n",
    })
    proc = run(root, "--verify")
    assert proc.returncode == 1
    assert "unclassified: surprise" in proc.stderr


def test_verify_catches_a_dev_tree_inside_runtime(tmp_path):
    root = make_repo(tmp_path, {
        "runtime/hooks/guard.py": "pass\n",
        "runtime/tests/test_x.py": "x = 1\n",
    })
    proc = run(root, "--verify")
    assert proc.returncode == 1
    assert "tests" in proc.stderr


def test_verify_catches_a_symlink_that_leaves_the_projection(tmp_path):
    root = make_repo(
        tmp_path,
        {"runtime/hooks/guard.py": "pass\n"},
        {"runtime/skills/stray": "../../experiments/thing"},
    )
    proc = run(root, "--verify")
    assert proc.returncode == 1
    assert "experiments" in proc.stderr


def test_an_undeclared_absolute_target_fails_verify(tmp_path):
    """Containment is answerable from the index even when existence is not, so
    an undeclared absolute target fails."""
    root = make_repo(
        tmp_path,
        {"runtime/hooks/guard.py": "pass\n"},
        {"runtime/skills/stray": "/home/jonathan/Repos/somewhere-else/skill"},
    )
    proc = run(root, "--verify")
    assert proc.returncode == 1
    assert "ALLOWED_ABSOLUTE" in proc.stderr, proc.stderr


def test_an_absolute_target_cannot_traverse_out_of_the_allowlist(tmp_path):
    root = make_repo(
        tmp_path,
        {"runtime/hooks/guard.py": "pass\n"},
        {"runtime/skills/stray":
         "/home/jonathan/.claude/skills-hm/../../Repos/claude-config/tests"},
    )
    proc = run(root, "--verify")
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert ".." in proc.stderr, proc.stderr
    assert "/home/jonathan/Repos/claude-config/tests" in proc.stderr, proc.stderr


def test_a_declared_absolute_target_is_merely_unverifiable(tmp_path):
    """A target outside every mount (here ~/Repos/router-agent) cannot be checked
    for existence, so the outcome is neither a pass nor a failure."""
    root = make_repo(
        tmp_path,
        {"runtime/hooks/guard.py": "pass\n"},
        {"runtime/skills/review-inbox":
            f"{layout.HOME}/Repos/router-agent/skills/review-inbox"},
    )
    proc = run(root, "--verify")
    assert proc.returncode == 0, proc.stderr
    assert "not checkable here" in proc.stdout
    assert "router-agent/skills/review-inbox" in proc.stdout


def test_skills_hm_is_no_longer_a_declared_prefix(tmp_path):
    """A `skills-hm` prefix in ALLOWED_ABSOLUTE would keep a path out of the
    projection open for no reason."""
    assert not any("skills-hm" in a for a in layout.ALLOWED_ABSOLUTE), \
        layout.ALLOWED_ABSOLUTE
    root = make_repo(
        tmp_path,
        {"runtime/hooks/guard.py": "pass\n"},
        {"runtime/skills/nixos-config-dev":
            f"{layout.HOME}/.claude/skills-hm/nixos-config-dev"},
    )
    proc = run(root, "--verify")
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "ALLOWED_ABSOLUTE" in proc.stderr, proc.stderr


NIXOS_SKILLS = (
    "nixos-config-dev",
    "nixos-automated-testing",
    "nixos-agent-testing",
    "nixos-agenix-secret",
    "nixos-binary-debug",
)


@pytest.mark.parametrize("name", NIXOS_SKILLS)
def test_the_nixos_skills_are_real_files_here(name):
    """Asserted from the index, where 100644 is a regular file and 120000 a
    symlink: a symlink out to another checkout fails."""
    path = f"{layout.RUNTIME_DIR}/skills/{name}/SKILL.md"
    entry = subprocess.run(["git", "ls-files", "-s", "--", path],
                           cwd=REPO_ROOT, capture_output=True, text=True)
    assert entry.returncode == 0, entry.stderr
    assert entry.stdout.strip(), f"{path} is not tracked"
    mode = entry.stdout.split()[0]
    assert mode == "100644", f"{path} is mode {mode}, expected a regular file"

    directory = subprocess.run(
        ["git", "ls-files", "-s", "--", f"{layout.RUNTIME_DIR}/skills/{name}"],
        cwd=REPO_ROOT, capture_output=True, text=True)
    assert "120000" not in directory.stdout, (
        f"{layout.RUNTIME_DIR}/skills/{name} still contains a symlink; the "
        f"skills-hm indirection is back:\n{directory.stdout}")


@pytest.mark.parametrize("name", NIXOS_SKILLS)
def test_the_nixos_skills_are_not_swallowed_by_gitignore(name):
    """Tracked content survives a later ignore rule, which shows only when the
    next file here cannot be added. A bare `<name>` or `**/<name>` reaches
    runtime/skills/; `skills/<name>` (relative to its .gitignore) does not."""
    # --no-index is required: without it `git check-ignore` skips paths in the
    # index and reports no match, and these paths are all tracked.
    proc = subprocess.run(
        ["git", "check-ignore", "-q", "--no-index", "--",
         f"{layout.RUNTIME_DIR}/skills/{name}"],
        cwd=REPO_ROOT)
    assert proc.returncode == 1, (
        f"{layout.RUNTIME_DIR}/skills/{name} is matched by a .gitignore rule; "
        "an unanchored skills/nixos-* rule is back")
