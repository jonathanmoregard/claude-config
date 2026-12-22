#!/usr/bin/env python3
"""Check the partition of this repository into `runtime/` and the dev trees.

Only `runtime/` is projected into `~/.claude`, through read-only bind mounts,
so `tests/`, `docs/`, `experiments/` and `research/` stay out of the directory
the agent reads. That is controlled deployment, not isolation: anything that
names the checkout's own path still reads them. The manifest below is an
explicit list and anything it does not recognise fails the check, so every new
top-level entry needs a decision. Touches no live path; safe in a worktree.

    runtime-layout.py [--verify]   check the built layout

Exit 0 success, 1 a verify failure, 2 usage.
"""

from __future__ import annotations

import argparse
import posixpath
import subprocess
import sys
from pathlib import Path

RUNTIME_DIR = "runtime"

# Projected into `~/.claude` read-only. Every entry here is reachable from a
# registered entrypoint, a skill, a declared command, or the user's own hand
# (`~/.claude/snap`, `~/.claude/ticktick-login`).
PROJECTED = (
    # directories
    "agents", "bin", "commands", "dev-container", "egress_guard",
    "hooks", "mcp-configs", "mcps", "permission-ledger",
    "recursive-self-improvement", "scripts", "skills", "templates", "todo",
    "tools", "wellbeing", "workers",
    # configuration the harness reads
    "CLAUDE.md", ".claude-powerline.json", "claude-powerline.json", "dcg.toml",
    "egress-sinks.json", "mcp-servers.json", "sandbox-soak.json", "settings.json",
    "settings-patch.json", "upstream-drift.json",
    # loose entrypoints, each named by a hook or run by hand
    "aggregator-recall-hook.py", "aggregator-transcript-guard.py",
    "date-check.sh", "date-reminder-hook.py", "date-reset.sh", "fable-warn.sh",
    "gcal-auth.py", "gcal-check.py",
    "nixos-reminder-hook.sh", "no-tell-run.py", "push-proposals.sh",
    "snap", "statusline-wrapper.sh",
    "sync-agent.sh", "ticktick-login", "worktree-additional-dirs.py",
)

TOOLCHAIN = (".node-version", "package.json", "package-lock.json", "tsconfig.json")

# Never projected.
DEV_ONLY = (
    "tests", "docs", "experiments", "research", "improvements",
    ".github", ".gitleaks.toml", ".coderabbit.yaml", *TOOLCHAIN,
)

# Stays at the repository root, outside `runtime/`. `vendor/` holds submodules
# of which only some subpaths are projected, each by its own bind mount.
# `codex/` is production code, but it runs from a checkout, not `~/.claude`.
ROOT_ONLY = (".gitignore", ".gitmodules", "vendor", "codex")

# The mounts keep `runtime/` one level below the root, so a relative link such
# as `runtime/skills/x -> ../../vendor/y` resolves the same on disk and under
# `~/.claude`. A link escaping the repository cannot, so it must be absolute.
HOME = "/home/jonathan"

# Prefixes of the only absolute targets a tracked symlink may have, so a stale
# or mistyped absolute link fails.
ALLOWED_ABSOLUTE = (
    f"{HOME}/Repos/router-agent",
)


def git(*args: str, cwd: Path) -> str:
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True,
                          text=True, check=True).stdout


def tracked_entries(root: Path) -> dict[str, str]:
    """Every tracked entry name -> where it sits, `root` or `runtime`.

    `runtime/` is transparent: an entry inside it is reported under its own
    name, so the manifest still decides every entry added there, and `runtime`
    itself is never an entry.
    """
    where: dict[str, str] = {}
    for line in git("ls-files", cwd=root).splitlines():
        if not line:
            continue
        if line == RUNTIME_DIR or line.startswith(RUNTIME_DIR + "/"):
            rest = line[len(RUNTIME_DIR) + 1:]
            if not rest:
                continue
            where[rest.split("/", 1)[0]] = RUNTIME_DIR
        else:
            where.setdefault(line.split("/", 1)[0], "root")
    return dict(sorted(where.items()))


def classify(root: Path) -> tuple[list[str], list[str], list[str], list[str]]:
    """(projected, dev_only, root_only, unclassified) over tracked entries."""
    entries = tracked_entries(root)
    known = set(PROJECTED) | set(DEV_ONLY) | set(ROOT_ONLY)
    return (
        [e for e in entries if e in set(PROJECTED)],
        [e for e in entries if e in set(DEV_ONLY)],
        [e for e in entries if e in set(ROOT_ONLY)],
        [e for e in entries if e not in known],
    )


def misplaced(root: Path) -> list[str]:
    """Entries sitting on the wrong side of the partition."""
    where = tracked_entries(root)
    wrong = [e for e in DEV_ONLY if where.get(e) == RUNTIME_DIR]
    wrong += [e for e in ROOT_ONLY if where.get(e) == RUNTIME_DIR]
    return wrong


def verify(root: Path) -> int:
    """Check a built layout, from the mount's point of view."""
    failures: list[str] = []
    runtime = root / RUNTIME_DIR
    if not runtime.is_dir():
        print(f"runtime-layout: no {RUNTIME_DIR}/ to verify", file=sys.stderr)
        return 1

    where = tracked_entries(root)
    top = {entry for entry, place in where.items() if place == RUNTIME_DIR}

    for entry in misplaced(root):
        side = "must never be" if entry in DEV_ONLY else "belongs at the repository root"
        failures.append(f"{entry} is inside {RUNTIME_DIR}/ and {side}")
    _, _, _, unclassified = classify(root)
    if unclassified:
        failures.append("unclassified: " + ", ".join(unclassified))

    # Per symlink: does the target lie inside the projection, and does it exist
    # (a dangling skill silently stops loading)? Absolute targets and targets in
    # uninitialised submodules cannot be checked for existence; they are
    # reported as unchecked, never as verified.
    allowed_outside = (
        "vendor/superpowers/hooks", "vendor/superpowers/skills",
        "vendor/superpowers/package.json", "vendor/everything-claude-code/skills",
    )
    checked = 0
    unverifiable: list[str] = []
    for line in git("ls-files", "-s", RUNTIME_DIR, cwd=root).splitlines():
        if not line.startswith("120000"):
            continue
        path = line.split("\t", 1)[1]
        target = git("cat-file", "-p", f":{path}", cwd=root).strip()
        exists = (root / path).exists()  # follows the link; False if dangling

        if target.startswith("/"):
            # Prefix-match the normalised target and reject `..` outright:
            # `<allowed>/../../Repos/claude-config/tests` reads as allowlisted
            # but escapes into a dev tree. normpath is lexical and cannot
            # resolve symlinks, hence the component check as well.
            normalised = posixpath.normpath(target)
            if ".." in target.split("/"):
                failures.append(
                    f"{path} -> {target} is absolute and contains a `..` "
                    f"component (normalises to {normalised}); spell the "
                    "target directly instead")
                continue
            declared = next((a for a in ALLOWED_ABSOLUTE
                             if normalised == a or normalised.startswith(a + "/")),
                            None)
            if not declared:
                failures.append(
                    f"{path} -> {target} is absolute but points outside every "
                    "path declared as deliberately leaving the projection "
                    "(ALLOWED_ABSOLUTE)")
            elif exists:
                checked += 1
            else:
                unverifiable.append(f"{path} -> {target} (absolute, absent here)")
            continue

        resolved = posixpath.normpath(
            posixpath.join(posixpath.dirname(path), target))
        in_runtime = resolved == RUNTIME_DIR or resolved.startswith(RUNTIME_DIR + "/")
        vendored = next((a for a in allowed_outside
                         if resolved == a or resolved.startswith(a + "/")), None)
        if not in_runtime and not vendored:
            failures.append(
                f"{path} -> {target} leaves {RUNTIME_DIR}/ for {resolved}, which "
                "is not a projected path")
            continue
        if exists:
            checked += 1
            continue
        if vendored:
            submodule = root / "/".join(vendored.split("/")[:2])
            uninitialised = not submodule.is_dir() or not any(submodule.iterdir())
            if uninitialised:
                unverifiable.append(
                    f"{path} -> {target} ({submodule.name} is not initialised)")
                continue
        failures.append(f"{path} -> {target} dangles: nothing at {resolved}")

    # Only entries this repository actually tracks -- the manifest lists what
    # is projected *if present*, so a tree with no `wellbeing/` is not broken.
    not_moved = [entry for entry, place in where.items()
                 if place == "root" and entry in set(PROJECTED)]
    if not_moved:
        failures.append("still at the root: " + ", ".join(not_moved))

    if failures:
        print(f"runtime-layout: {len(failures)} problem(s)", file=sys.stderr)
        for failure in failures:
            print(f"  {failure}", file=sys.stderr)
        return 1
    print(f"runtime-layout: {RUNTIME_DIR}/ holds {len(top)} projected entries, "
          f"no dev-only tree; {checked} symlink(s) resolve to something that "
          f"exists, {len(unverifiable)} not checkable here")
    for note in unverifiable:
        print(f"  unchecked: {note}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--verify", action="store_true",
                        help="the only mode, and the default")
    parser.add_argument("--repo-root", type=Path, default=None)
    args = parser.parse_args(argv)

    root = args.repo_root
    if root is None:
        try:
            root = Path(git("rev-parse", "--show-toplevel", cwd=Path.cwd()).strip())
        except (subprocess.CalledProcessError, FileNotFoundError):
            print("runtime-layout: not a git repository", file=sys.stderr)
            return 2
    root = root.resolve()

    return verify(root)


if __name__ == "__main__":
    sys.exit(main())
