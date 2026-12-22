#!/usr/bin/env python3
"""Nothing may leave an untracked file behind in the live config repo.

The recurring bug is an ignore rule pinned to the one filename a writer emitted
the day the rule was written, while the writer emits another. So instead of "the
tree is clean now" (true on any morning nothing ran), every known writer's output
must be accounted for: an own writer writes under ``~/.local/state/<thing>/``, and
the ``claude`` binary's files are gitignored from its own state registry.
"""
from __future__ import annotations

import mmap
import os
import re
import shutil
import subprocess
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
# Only the projected config lives under runtime/; tests/ stays at the repo root.
RUNTIME = REPO / "runtime" if (REPO / "runtime").is_dir() else REPO
# The same anchor as a repo-relative prefix, for `git check-ignore`, which is
# asked about paths and answers from the ignore files that sit beside them.
RT = "runtime/" if RUNTIME != REPO else ""

# Registry entries that are genuine user config and must stay trackable. The
# harness reads them from the same directory it drops state into, so the two
# classes are only separable by hand.
HARNESS_CONFIG_ALLOWLIST = {"keybindings.json", "CLAUDE.md", "settings.json"}

# The bundle builds each config-home path as `join(<configHome>(), "<name>")`.
# The getter's minified name changes per build, so it is learned from one call
# known to exist (daemon.status.json) and every literal joined onto the same
# getter is collected.
REGISTRY_ANCHOR = b'(),"daemon.status.json")'
REGISTRY_NAME = re.compile(rb'"([^"]+)"\)')
GETTER_NAME = re.compile(rb'([A-Za-z_$][\w$]*)$')
IDENT_BYTE = re.compile(rb'[\w$]')

# Writers we own that must write outside the repo. Each row: (source file, a
# fragment marking the lines doing the writing, the state-dir root those lines
# must name, substrings they must not contain).
RELOCATED_WRITERS = [
    (
        "scripts/proposal-intake-gate.py",
        "gate-scorer-raw-",
        "~/.local/state/proposal-intake-gate",
        (".claude/logs", ".claude/"),
    ),
    (
        "scripts/proposal-intake-gate.py",
        "gate.lock",
        "~/.local/state/proposal-intake-gate",
        (".claude/logs", ".claude/"),
    ),
]

# Shapes that legitimately land inside the repo and therefore need a rule.
# Representative filenames, not globs: check-ignore answers about paths.
MUST_BE_IGNORED = [
    # Runtime logs the cron entries append to.
    "logs/habit-tracker.log",
    # claude-cl-sync's staging tree: the nix unit declares this path, so it cannot
    # be relocated.
    "container-staging/whatever-gets-staged-next",
]

# Source trees that are vendored, generated, or someone else's.
SKIP_DIRS = {
    ".git", "plugins", "projects", "homunculus", "reflections", "sessions",
    "cache", "node_modules", "__pycache__", ".venv", ".pytest_cache",
    "downloads", "backups", "file-history", "shell-snapshots", "telemetry",
    "tmp", "docs", "stage", "workers", "loops", "token-optimizer",
}

# A literal path under ~/.claude/logs, or a $LOG_DIR/ reference (run-evaluate's
# spelling of the same directory), with the basename captured.
LOGS_WRITE = re.compile(
    r"""(?:~|\$HOME|\$\{?HOME\}?|\$CLAUDE_HOME|\$\{?CLAUDE_HOME\}?|/home/[^/\s"']+)"""
    r"""/\.claude/logs/([^\s"'`)]+)"""
    r"""|\$\{?LOG_DIR\}?/([^\s"'`)]+)"""
)


def git(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", "-C", str(REPO), *args],
        capture_output=True, text=True, check=False,
    )


def is_ignored(relpath: str) -> tuple[bool, str]:
    """(matched, the rule that matched) for a path relative to the repo."""
    proc = git("check-ignore", "-v", "--", relpath)
    return proc.returncode == 0, proc.stdout.strip()


def find_claude_binary() -> Path | None:
    """The harness binary, if this machine has one. The launcher shim keeps
    real builds under ~/.local/share/claude/versions/<version>."""
    versions = Path.home() / ".local/share/claude/versions"
    if versions.is_dir():
        builds = [p for p in versions.iterdir() if p.is_file() and os.access(p, os.X_OK)]
        if builds:
            return max(builds, key=lambda p: p.stat().st_mtime)
    which = shutil.which("claude")
    if which:
        resolved = Path(which).resolve()
        # A shell shim is not the bundle; only accept something binary-sized.
        if resolved.is_file() and resolved.stat().st_size > 1_000_000:
            return resolved
    return None


def harness_config_home_names(binary: Path) -> set[str]:
    """Every literal name the bundle joins directly onto its config home."""
    names: set[str] = set()
    with open(binary, "rb") as fh:
        with mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ) as data:
            anchor = data.find(REGISTRY_ANCHOR)
            if anchor == -1:
                return names
            getter = GETTER_NAME.search(data[max(0, anchor - 64):anchor])
            if getter is None:
                return names
            needle = getter.group(1) + b'(),"'
            pos = data.find(needle)
            while pos != -1:
                # `xwe()` is another function, not `we()`.
                if not IDENT_BYTE.match(data[pos - 1:pos]):
                    start = pos + len(needle) - 1
                    m = REGISTRY_NAME.match(data[start:start + 256])
                    if m:
                        names.add(m.group(1).decode())
                pos = data.find(needle, pos + 1)
    return names


def harness_state_files(binary: Path) -> set[str]:
    """The harness's state files in ~/.claude; directories have their own rules."""
    return {n for n in harness_config_home_names(binary)
            if "/" not in n and ("." in n or n.startswith("."))}


def source_files() -> list[Path]:
    out = []
    for root, dirs, files in os.walk(REPO):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS and not d.startswith(".")]
        for name in files:
            if name.endswith((".py", ".sh", ".nix", ".bash")):
                out.append(Path(root) / name)
    return out


class HarnessStateIsIgnored(unittest.TestCase):
    """The `claude` binary writes these; we cannot relocate them, so the
    ignore list has to be complete rather than reactive."""

    def test_registry_is_readable(self):
        binary = find_claude_binary()
        if binary is None:
            self.skipTest("no claude bundle on this machine")
        names = harness_config_home_names(binary)
        self.assertIn("daemon.status.json", names)
        self.assertIn("settings.json", names)
        # A registry that suddenly parses to a handful of entries means the
        # bundle layout moved and this test stopped guarding anything.
        self.assertGreaterEqual(
            len(names), 20,
            "state registry parsed to %d entries — parser is out of date "
            "against the bundle, not a real shrink" % len(names))
        self.assertGreaterEqual(len(harness_state_files(binary)), 10)

    def test_every_harness_state_file_is_ignored(self):
        binary = find_claude_binary()
        if binary is None:
            self.skipTest("no claude bundle on this machine")
        missing = []
        for name in sorted(harness_state_files(binary)):
            if name in HARNESS_CONFIG_ALLOWLIST:
                continue
            matched, _rule = is_ignored(name)
            if not matched:
                missing.append(name)
        self.assertEqual(
            [], missing,
            "harness writes these into ~/.claude and no ignore rule covers "
            "them; each will show up as untracked the first time the harness "
            "touches it:\n  " + "\n  ".join(missing))

    def test_allowlisted_config_stays_trackable(self):
        # The inverse failure: a broad rule that swallows real config.
        for name in sorted(HARNESS_CONFIG_ALLOWLIST):
            matched, rule = is_ignored(name)
            self.assertFalse(
                matched,
                "%s is user config and must stay trackable, but %s ignores it"
                % (name, rule))


class OwnWritersAreRelocated(unittest.TestCase):
    """Writers we control get moved out of the repo, never ignored into it."""

    def test_relocated_writers_name_the_state_dir(self):
        for rel, marker, state_root, _forbidden in RELOCATED_WRITERS:
            with self.subTest(source=rel, emits=marker):
                text = (RUNTIME / rel).read_text(encoding="utf-8")
                self.assertIn(
                    state_root, text,
                    "%s emits %s* but never names %s" % (rel, marker, state_root))

    def test_relocated_writers_do_not_target_the_repo(self):
        for rel, marker, _state_root, forbidden in RELOCATED_WRITERS:
            text = (RUNTIME / rel).read_text(encoding="utf-8")
            hits = 0
            for lineno, line in enumerate(text.splitlines(), 1):
                if marker not in line or line.lstrip().startswith("#"):
                    continue
                hits += 1
                for bad in forbidden:
                    with self.subTest(source=rel, line=lineno, forbidden=bad):
                        self.assertNotIn(
                            bad, line,
                            "%s:%d puts %s back inside the config repo"
                            % (rel, lineno, marker))
            with self.subTest(source=rel, emits=marker):
                # A marker nobody matches means the writer was renamed and this
                # row stopped guarding anything.
                self.assertGreater(
                    hits, 0, "no line in %s carries %r any more" % (rel, marker))

    def test_no_source_writes_a_non_log_name_into_claude_logs(self):
        offenders = []
        for path in source_files():
            try:
                text = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            for lineno, line in enumerate(text.splitlines(), 1):
                for match in LOGS_WRITE.finditer(line):
                    name = match.group(1) or match.group(2)
                    # Strip trailing sentence punctuation and closing braces: these paths turn up
                    # in prose ("~/.claude/logs/foo.log.") and in `${VAR:-$HOME/.claude/logs/x.log}`.
                    base = name.rstrip('"\'`,;:).}')
                    if base.endswith(".log") or base in ("", "/"):
                        continue
                    offenders.append(
                        "%s:%d -> logs/%s"
                        % (path.relative_to(REPO), lineno, base))
        self.assertEqual(
            [], offenders,
            "these write a non-.log file into ~/.claude/logs, which "
            "`logs/*.log` does not cover — move the output to "
            "~/.local/state/<thing>/ rather than widening the rule:\n  "
            + "\n  ".join(offenders))


class InRepoRuntimeIsIgnored(unittest.TestCase):
    def test_shapes_that_must_stay_ignored(self):
        for rel in MUST_BE_IGNORED:
            with self.subTest(path=rel):
                matched, rule = is_ignored(rel)
                self.assertTrue(matched, "no ignore rule matches %s" % rel)
                self.assertTrue(rule, "check-ignore gave no rule for %s" % rel)


if __name__ == "__main__":
    unittest.main(verbosity=2)
