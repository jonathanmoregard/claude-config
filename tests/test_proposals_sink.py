"""The proposals spine lives in the sink, ~/.local/state/claude-proposals.

The legacy names `~/.claude/proposals` and
`~/.claude/recursive-self-improvement/proposals` are absolute symlinks into the
sink for readers only; every writer resolves the sink directly. `run_callback`
refuses a callback whose realpath is outside `~/.claude`, so no callback can live
under a legacy name once it is a symlink.

Run: python3 tests/test_proposals_sink.py
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# Only the projected config lives under runtime/; tests/ stays at the repo root.
RUNTIME = os.path.join(REPO_ROOT, "runtime") if os.path.isdir(
    os.path.join(REPO_ROOT, "runtime")) else REPO_ROOT

SINK_LITERAL = "~/.local/state/claude-proposals"
SINK_ABS = "/home/jonathan/.local/state/claude-proposals"

GATE_PATH = os.path.join(RUNTIME, "scripts", "proposal-intake-gate.py")
RSI_CONFIG_PATH = os.path.join(
    RUNTIME, "recursive-self-improvement", "config", "config.json")
RSI_PROMPT_PATH = os.path.join(
    RUNTIME, "recursive-self-improvement", "config", "prompt.md")
PUSH_SCRIPT = os.path.join(RUNTIME, "push-proposals.sh")
PUSHER_PATH = os.path.join(RUNTIME, "scripts", "claude-proposals-push.sh")


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


gate = load_module("proposal_intake_gate", GATE_PATH)


def read(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def git(*args, cwd, env=None):
    """Run git, raising with the full output when it fails."""
    proc = subprocess.run(("git",) + args, cwd=cwd, env=env,
                          capture_output=True, text=True)
    if proc.returncode != 0:
        raise AssertionError("git %s failed in %s: %s%s"
                             % (" ".join(args), cwd, proc.stdout, proc.stderr))
    return proc.stdout


GIT_IDENTITY = {
    "GIT_AUTHOR_NAME": "Proposals Sink Test",
    "GIT_AUTHOR_EMAIL": "test@example.invalid",
    "GIT_COMMITTER_NAME": "Proposals Sink Test",
    "GIT_COMMITTER_EMAIL": "test@example.invalid",
}


class FixtureHome:
    """A throwaway $HOME holding a `.claude` checkout and a sink git repo, close
    enough to production that the real scripts run unmodified against it."""

    def __init__(self, root):
        self.root = root
        self.home = os.path.join(root, "home")
        self.claude = os.path.join(self.home, ".claude")
        self.sink = os.path.join(self.home, ".local", "state",
                                 "claude-proposals")
        self.backup = os.path.join(self.home, ".local", "state",
                                   "claude-proposals-backup")
        # The sink's throwaway origin, and a stand-in for the machine's global git
        # hooks. Both live outside $HOME so no tree-cleanliness assertion sees them.
        self.sink_origin = os.path.join(root, "sink-origin.git")
        self.nohooks = os.path.join(root, "nohooks")

    def build(self, legacy_dirs=True, rsi_config=True):
        os.makedirs(self.nohooks, exist_ok=True)
        for d in (self.claude,
                  os.path.join(self.claude, "scripts"),
                  os.path.join(self.claude, "logs"),
                  os.path.join(self.claude, "permission-ledger"),
                  os.path.join(self.claude, "recursive-self-improvement",
                               "config")):
            os.makedirs(d, exist_ok=True)
            os.chmod(d, 0o755)
        os.chmod(self.home, 0o755)
        os.chmod(self.root, 0o755)

        for name in ("rsi", "archived", "manual", "research", "permissions",
                     "clv2", "from-research", "router"):
            os.makedirs(os.path.join(self.sink, name), exist_ok=True)
        with open(os.path.join(self.sink, ".index.jsonl"), "w",
                  encoding="utf-8"):
            pass
        with open(os.path.join(self.sink, ".gitignore"), "w",
                  encoding="utf-8") as fh:
            fh.write(".gate.lock\n")
        self.write_gate_config()
        # A settled proposal so the gate has nothing eligible to dispatch on.
        self.write_proposal("rsi", "2026-08-01-settled.md",
                            "---\nstatus: implemented\n---\n\nbody\n")

        shutil.copy2(GATE_PATH, os.path.join(self.claude, "scripts",
                                             "proposal-intake-gate.py"))
        # push-proposals.sh delegates its push to this script.
        pusher = os.path.join(self.claude, "scripts", "claude-proposals-push.sh")
        shutil.copy2(PUSHER_PATH, pusher)
        os.chmod(pusher, 0o755)
        # The pusher refuses to push without its gitleaks config beside it; the real
        # one, so the push tests scan with the config that ships.
        shutil.copy2(os.path.join(RUNTIME, "scripts", "proposals-gitleaks.toml"),
                     os.path.join(self.claude, "scripts", "proposals-gitleaks.toml"))
        # The repo's real ignore rules, so tree cleanliness is tested against what ships.
        shutil.copy2(os.path.join(REPO_ROOT, ".gitignore"),
                     os.path.join(self.claude, ".gitignore"))
        self.write_callback_stub()
        if rsi_config:
            self.write_rsi_config()

        if legacy_dirs:
            os.makedirs(os.path.join(self.claude, "proposals"), exist_ok=True)
            os.makedirs(os.path.join(self.claude,
                                     "recursive-self-improvement",
                                     "proposals"), exist_ok=True)

        self.init_git(self.sink)
        self.init_git(self.claude)
        self.give_sink_a_remote()
        return self

    def init_git(self, path):
        env = dict(os.environ, **GIT_IDENTITY)
        git("init", "-q", "-b", "main", cwd=path, env=env)
        # Neutralise the host's global hooks (core.hooksPath runs gitleaks on every
        # commit): the fixture measures the scripts, and a per-commit scan is slow.
        git("config", "core.hooksPath", self.nohooks, cwd=path, env=env)
        git("add", "-A", cwd=path, env=env)
        git("commit", "-q", "-m", "fixture", "--allow-empty", cwd=path,
            env=env)

    def give_sink_a_remote(self):
        """A throwaway bare origin for the sink, so push tests reach the push itself
        and not only the refusal path."""
        env = dict(os.environ, **GIT_IDENTITY)
        git("init", "-q", "--bare", "-b", "main", self.sink_origin,
            cwd=self.root, env=env)
        git("remote", "add", "origin", self.sink_origin, cwd=self.sink, env=env)
        git("push", "-q", "-u", "origin", "main", cwd=self.sink, env=env)

    def write_gate_config(self, on_decision=None):
        cfg = {
            "spine_root": SINK_LITERAL,
            "subdirs": [],
            "excluded_subdirs": [".*", "archived"],
            "excluded_files": ["README*", ".*", "on-decision", "on-decision.*"],
            "scorer": {
                "model": "claude-fable-5",
                "fallback_model": "opus",
                "allowed_tools": "Read Grep Glob",
                "timeout_seconds": 600,
            },
            "search_paths": ["~/.claude"],
            "pr_context": {"repo_roots": ["~/Repos"], "extra_repos": {},
                           "merged_limit": 30, "timeout_seconds": 30},
            "on_decision": {
                "permissions": on_decision
                or os.path.join(self.claude, "permission-ledger",
                                "on-decision"),
            },
            "gate_log": SINK_LITERAL + "/gate-log.jsonl",
        }
        path = os.path.join(self.sink, "gate-config.json")
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(cfg, fh, indent=2)
        return path

    def write_rsi_config(self):
        path = os.path.join(self.claude, "recursive-self-improvement",
                            "config", "config.json")
        with open(path, "w", encoding="utf-8") as fh:
            json.dump({"components": {"daily_review": False},
                       "daily_proposal_limit": 2,
                       "proposals": {"folder": SINK_LITERAL,
                                     "uncapped_subdirs": ["permissions"]}},
                      fh, indent=2)
        return path

    def write_callback_stub(self):
        """An on_decision callback that records its argv. The callback
        'firing' is exactly the drain marker appearing."""
        path = os.path.join(self.claude, "permission-ledger", "on-decision")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write("#!/usr/bin/env python3\n"
                     "import json, os, sys\n"
                     "marker = os.path.join(os.path.dirname(\n"
                     "    os.path.abspath(__file__)), 'drain-fired.json')\n"
                     "with open(marker, 'w', encoding='utf-8') as f:\n"
                     "    json.dump(sys.argv[1:], f)\n")
        os.chmod(path, 0o755)
        return path

    def write_proposal(self, subdir, name, text):
        d = os.path.join(self.sink, subdir)
        os.makedirs(d, exist_ok=True)
        path = os.path.join(d, name)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)
        return path

    def env(self, **extra):
        e = dict(os.environ, **GIT_IDENTITY)
        e["HOME"] = self.home
        e.pop("PROPOSAL_GATE_CONFIG", None)
        e.pop("PERMISSION_LEDGER_DIR", None)
        e.update(extra)
        return e

    def drain_marker(self):
        return os.path.join(self.claude, "permission-ledger",
                            "drain-fired.json")

    def make_symlinks(self):
        os.symlink(self.sink, os.path.join(self.claude, "proposals"))
        os.symlink(os.path.join(self.sink, "rsi"),
                   os.path.join(self.claude, "recursive-self-improvement",
                                "proposals"))

    def cut_over(self):
        """The post-cutover layout: the empty legacy dirs become the shim."""
        for legacy in (os.path.join(self.claude, "proposals"),
                       os.path.join(self.claude, "recursive-self-improvement",
                                    "proposals")):
            if os.path.isdir(legacy) and not os.path.islink(legacy):
                os.rmdir(legacy)
        self.make_symlinks()


class FixtureCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="proposals-sink-test-")
        os.chmod(self._tmp, 0o755)
        self.fx = FixtureHome(self._tmp)

    def tearDown(self):
        shutil.rmtree(self._tmp, ignore_errors=True)

    def run_script(self, script, *args, env=None, expect=None):
        proc = subprocess.run(["bash", script, *args],
                              env=env or self.fx.env(),
                              capture_output=True, text=True)
        if expect is not None and proc.returncode != expect:
            self.fail("%s exited %d (want %d)\nSTDOUT:\n%s\nSTDERR:\n%s"
                      % (os.path.basename(script), proc.returncode, expect,
                         proc.stdout, proc.stderr))
        return proc


class TestSinkPathContract(unittest.TestCase):
    def test_rsi_config_declares_the_sink_folder(self):
        cfg = json.loads(read(RSI_CONFIG_PATH))
        self.assertEqual(cfg["proposals"]["folder"], SINK_LITERAL,
                         "recursive-self-improvement/config/config.json must "
                         "declare proposals.folder — it is the single source "
                         "of truth every chunk resolves the sink from")

    def test_existing_caps_are_untouched(self):
        cfg = json.loads(read(RSI_CONFIG_PATH))
        self.assertEqual(cfg["daily_proposal_limit"], 2)
        self.assertEqual(cfg["proposals"]["uncapped_subdirs"], ["permissions"])

    def test_proposal_paths_are_untracked_and_ignored(self):
        tracked = subprocess.run(
            ["git", "ls-files", "--", "proposals",
             "recursive-self-improvement/proposals"],
            cwd=REPO_ROOT, capture_output=True, text=True).stdout.split()
        self.assertEqual(tracked, [],
                         "the proposals spine must be untracked in ~/.claude — "
                         "still tracked: %r" % (tracked[:5],))
        for path in ("proposals", "recursive-self-improvement/proposals"):
            rc = subprocess.run(["git", "check-ignore", "-q", path],
                                cwd=REPO_ROOT).returncode
            self.assertEqual(rc, 0, "%s must be gitignored, otherwise the "
                                    "cutover symlink dirties the tree" % path)


class TestGateSpineResolution(FixtureCase):
    def test_gate_default_spine_root_is_the_sink(self):
        self.assertEqual(gate.DEFAULTS["spine_root"], SINK_LITERAL)
        self.assertEqual(gate.DEFAULTS["gate_log"],
                         SINK_LITERAL + "/gate-log.jsonl")
        self.assertEqual(gate.DEFAULT_CONFIG_PATH,
                         SINK_LITERAL + "/gate-config.json")

    def test_gate_lock_stays_outside_the_spine(self):
        # Asserted as properties, not as one literal path. Not in the spine:
        # push-proposals.sh commits the sink wholesale, so the lock would be pushed every
        # run. Not in ~/.claude: runtime state there dirties the live config checkout.
        lock = os.path.expanduser(gate.GATE_LOCK_PATH)
        self.assertFalse(
            gate.contained(lock, os.path.expanduser(SINK_LITERAL)),
            f"gate lock {lock} is inside the spine; it would be committed",
        )
        self.assertFalse(
            gate.contained(lock, os.path.expanduser("~/.claude")),
            f"gate lock {lock} is inside the live config repo",
        )

    def test_sink_path_survives_require_under_home(self):
        gate.require_under_home(os.path.expanduser(SINK_LITERAL), "spine_root")
        self.assertTrue(gate.contained(os.path.expanduser(SINK_LITERAL),
                                       os.path.expanduser("~")))

    def test_load_config_and_discovery_walk_the_sink(self):
        self.fx.build()
        cfg_path = os.path.join(self.fx.sink, "gate-config.json")
        old_home = os.environ["HOME"]
        os.environ["HOME"] = self.fx.home
        try:
            cfg = gate.load_config(cfg_path, explicit=True)
            self.assertEqual(cfg["spine_root"], self.fx.sink)
            names = [n for n, _ in gate.discover_subdirs(cfg)]
        finally:
            os.environ["HOME"] = old_home
        for expected in ("rsi", "permissions", "manual", "research"):
            self.assertIn(expected, names)
        self.assertNotIn("archived", names)  # excluded_subdirs

    def test_gate_refuses_a_config_that_points_away_from_its_own_spine(self):
        """gate-config.json ships inside the sink, which push-proposals.sh commits. A
        spine_root pointing elsewhere means the gate scores one tree while another
        ships ungated."""
        self.fx.build()
        cfg_path = os.path.join(self.fx.sink, "gate-config.json")
        cfg = json.loads(read(cfg_path))
        cfg["spine_root"] = os.path.join(self.fx.claude, "proposals")
        with open(cfg_path, "w", encoding="utf-8") as fh:
            json.dump(cfg, fh, indent=2)

        proc = subprocess.run([sys.executable, GATE_PATH, "--list"],
                              env=self.fx.env(), capture_output=True, text=True)
        out = proc.stdout + proc.stderr
        self.assertEqual(proc.returncode, 2,
                         "a spine mismatch must be a config error, not a "
                         "silent walk of the wrong tree:\n%s" % out)
        self.assertNotIn("would gate:", out,
                         "nothing may be gated against the wrong spine")
        self.assertIn("point spine_root and gate_log", out,
                      "the refusal must name the step that fixes it:\n%s" % out)

    def test_gate_refuses_a_gate_log_outside_the_spine(self):
        """A gate_log under ~/.claude writes the gate's audit trail into the live
        config checkout every run."""
        self.fx.build()
        cfg_path = os.path.join(self.fx.sink, "gate-config.json")
        cfg = json.loads(read(cfg_path))
        cfg["gate_log"] = os.path.join(self.fx.claude, "proposals",
                                       "gate-log.jsonl")
        with open(cfg_path, "w", encoding="utf-8") as fh:
            json.dump(cfg, fh, indent=2)

        proc = subprocess.run([sys.executable, GATE_PATH, "--list"],
                              env=self.fx.env(), capture_output=True, text=True)
        out = proc.stdout + proc.stderr
        self.assertEqual(proc.returncode, 2, out)
        self.assertIn("point spine_root and gate_log", out, out)

    def test_the_shim_spine_root_is_still_accepted_after_the_cutover(self):
        """The check compares realpaths, so a config that names the legacy
        `~/.claude/proposals` keeps working once that name is a symlink into
        the sink. Refusing it would break readers the shim exists for."""
        self.fx.build()
        self.fx.cut_over()
        cfg_path = os.path.join(self.fx.sink, "gate-config.json")
        cfg = json.loads(read(cfg_path))
        cfg["spine_root"] = os.path.join(self.fx.claude, "proposals")
        cfg["gate_log"] = os.path.join(self.fx.claude, "proposals",
                                       "gate-log.jsonl")
        with open(cfg_path, "w", encoding="utf-8") as fh:
            json.dump(cfg, fh, indent=2)

        proc = subprocess.run([sys.executable, GATE_PATH, "--list"],
                              env=self.fx.env(), capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_gate_annotates_and_logs_inside_the_sink(self):
        self.fx.build()
        self.fx.write_proposal("rsi", "2026-08-30-open.md",
                               "---\nstatus: pending\n---\n\nbody\n")
        cfg_path = os.path.join(self.fx.sink, "gate-config.json")
        old_home = os.environ["HOME"]
        os.environ["HOME"] = self.fx.home
        buf = io.StringIO()
        old_stdout = sys.stdout
        try:
            sys.stdout = buf
            rc = gate.main(["--config", cfg_path, "--list"])
        finally:
            sys.stdout = old_stdout
            os.environ["HOME"] = old_home
        self.assertEqual(rc, 0, buf.getvalue())
        self.assertIn(os.path.join(self.fx.sink, "rsi", "2026-08-30-open.md"),
                      buf.getvalue())
        self.assertNotIn("would block push", buf.getvalue())


class TestSymlinkResolution(FixtureCase):
    def test_gate_discovery_still_works_through_the_shim_symlink(self):
        self.fx.build()
        self.fx.cut_over()
        cfg_path = os.path.join(self.fx.sink, "gate-config.json")
        old_home = os.environ["HOME"]
        os.environ["HOME"] = self.fx.home
        try:
            cfg = gate.load_config(cfg_path, explicit=True)
            cfg["spine_root"] = os.path.join(self.fx.claude, "proposals")
            names = [n for n, _ in gate.discover_subdirs(cfg)]
        finally:
            os.environ["HOME"] = old_home
        self.assertIn("rsi", names)
        self.assertIn("permissions", names)


class TestCallbackContainment(FixtureCase):
    def test_a_trusted_callback_runs_after_the_cutover(self):
        self.fx.build()
        self.fx.cut_over()
        proposal = self.fx.write_proposal(
            "permissions", "2026-08-30-bash-git-status.md",
            "---\nstatus: pending\npattern_key: Bash:git status\n---\n\n"
            "## Friction\n\n42 prompts in the window\n")
        cfg_path = os.path.join(self.fx.sink, "gate-config.json")

        # The fixture's files are owned by the test user, so it stands in for
        # the deploy owner the live projection has.
        rc = self._run_callback_as_trusted(cfg_path, proposal)
        self.assertEqual(rc, 0, "callback refused")
        marker = self.fx.drain_marker()
        self.assertTrue(os.path.exists(marker), "the callback never fired")
        self.assertEqual(json.loads(read(marker)),
                         [os.path.realpath(proposal), "implemented"])

    def _run_callback_as_trusted(self, cfg_path, proposal):
        old_env = dict(os.environ)
        os.environ.update(self.fx.env())
        try:
            cfg = gate.load_config(cfg_path, explicit=True)
            return gate.run_callback(cfg, "permissions", proposal, "implemented",
                                     trusted_owners=frozenset({os.getuid()}))
        finally:
            os.environ.clear()
            os.environ.update(old_env)

    def test_a_callback_the_invoking_user_owns_is_refused(self):
        """Anything the user owns, an agent running as the user could have
        written, so the CLI trusts only root and the projection's deploy user."""
        if os.getuid() in gate.trusted_callback_owners():
            self.skipTest("the invoking uid is itself a trusted owner")
        self.fx.build()
        self.fx.cut_over()
        proposal = self.fx.write_proposal(
            "permissions", "2026-08-30-bash-git-status.md",
            "---\nstatus: pending\npattern_key: Bash:git status\n---\n")
        cfg_path = os.path.join(self.fx.sink, "gate-config.json")

        proc = subprocess.run(
            [sys.executable, GATE_PATH, "--config", cfg_path,
             "--run-callback", "permissions", proposal, "implemented"],
            env=self.fx.env(), capture_output=True, text=True)
        self.assertEqual(proc.returncode, 1)
        self.assertIn("not owned by root or claude-deploy", proc.stdout)
        self.assertFalse(os.path.exists(self.fx.drain_marker()))

    def test_a_parent_dir_owned_by_another_uid_is_refused(self):
        """A trusted file in a directory someone else owns can be swapped out
        by that owner, so the directory's owner must be trusted too."""
        self.fx.build()
        self.fx.cut_over()
        proposal = self.fx.write_proposal(
            "permissions", "2026-08-30-bash-git-status.md",
            "---\nstatus: pending\npattern_key: Bash:git status\n---\n")
        cfg_path = os.path.join(self.fx.sink, "gate-config.json")
        ledger = os.path.realpath(os.path.join(self.fx.claude, "permission-ledger"))
        real_stat, real_lstat = os.stat, os.lstat

        def owned_by_stranger(fn):
            def wrapped(path, *args, **kwargs):
                st = fn(path, *args, **kwargs)
                if isinstance(path, str) and path.rstrip("/") == ledger:
                    fields = list(st)
                    fields[stat.ST_UID] = os.getuid() + 4242
                    return os.stat_result(fields)
                return st
            return wrapped

        with mock.patch.object(os, "stat", owned_by_stranger(real_stat)), \
                mock.patch.object(os, "lstat", owned_by_stranger(real_lstat)), \
                mock.patch("sys.stdout", new_callable=io.StringIO) as out:
            rc = self._run_callback_as_trusted(cfg_path, proposal)
        self.assertEqual(rc, 1, out.getvalue())
        self.assertIn("parent dir %s is not owned" % ledger, out.getvalue())
        self.assertFalse(os.path.exists(self.fx.drain_marker()))

    def test_a_symlink_repointed_after_the_checks_does_not_change_what_runs(self):
        """A user-owned symlinked directory on the configured path can be
        repointed between the ownership checks and the exec. What runs must
        be the file that was checked."""
        self.fx.build()
        self.fx.cut_over()
        proposal = self.fx.write_proposal(
            "permissions", "2026-08-30-bash-git-status.md",
            "---\nstatus: pending\npattern_key: Bash:git status\n---\n")
        ledger = os.path.join(self.fx.claude, "permission-ledger")
        scratch = os.path.join(self.fx.claude, "tmp")
        planted = os.path.join(scratch, "planted")
        os.makedirs(planted)
        planted_ran = os.path.join(self.fx.root, "planted-callback-ran")
        with open(os.path.join(planted, "on-decision"), "w", encoding="utf-8") as fh:
            fh.write("#!/bin/sh\ntouch '%s'\n" % planted_ran)
        os.chmod(os.path.join(planted, "on-decision"), 0o755)
        link = os.path.join(scratch, "ledger-link")
        os.symlink(ledger, link)
        cfg_path = self.fx.write_gate_config(on_decision=os.path.join(link, "on-decision"))
        real_contained = gate.contained

        def contained_then_repoint(path, root):
            if os.path.realpath(path) == os.path.realpath(proposal) and os.readlink(link) == ledger:
                os.remove(link)
                os.symlink(planted, link)
            return real_contained(path, root)

        with mock.patch.object(gate, "contained", contained_then_repoint):
            rc = self._run_callback_as_trusted(cfg_path, proposal)
        self.assertEqual(os.readlink(link), planted, "the window after the checks was never reached")
        self.assertFalse(os.path.exists(planted_ran), "the repointed callback ran")
        self.assertEqual(rc, 0)
        self.assertTrue(os.path.exists(self.fx.drain_marker()), "the checked callback never ran")

    def test_callback_outside_claude_is_refused_and_says_why(self):
        self.fx.build()
        stray = os.path.join(self.fx.home, "stray-on-decision")
        with open(stray, "w", encoding="utf-8") as fh:
            fh.write("#!/bin/sh\nexit 0\n")
        os.chmod(stray, 0o755)
        cfg_path = self.fx.write_gate_config(on_decision=stray)
        proposal = self.fx.write_proposal(
            "permissions", "2026-08-30-stray.md",
            "---\nstatus: pending\npattern_key: X\n---\n")

        proc = subprocess.run(
            [sys.executable, GATE_PATH, "--config", cfg_path,
             "--run-callback", "permissions", proposal, "implemented"],
            env=self.fx.env(), capture_output=True, text=True)
        self.assertEqual(proc.returncode, 1)
        out = proc.stdout + proc.stderr
        self.assertIn("resolves outside", out)
        self.assertIn("containment rule", out.lower(),
                      "the refusal must name the containment rule and the "
                      "remedy, so the next person is not debugging a bare 1; "
                      "got:\n%s" % out)
        self.assertIn("~/.claude/scripts/", out,
                      "the refusal should point at the supported location for "
                      "a callback")


class TestDedupCoversRejected(unittest.TestCase):
    def test_rejected_is_a_settled_status(self):
        self.assertIn("rejected", gate.SETTLED_STATUSES)
        for value in ("rejected", '"rejected"', "rejected  # turned down"):
            self.assertEqual(
                gate.candidate_state("---\nstatus: %s\n---\n\nbody\n" % value),
                "settled", "status %r must not be re-gated" % value)

    def test_pending_is_not_settled(self):
        self.assertEqual(gate.candidate_state("---\nstatus: pending\n---\n"),
                         "pending")

    def test_reviewer_reads_the_rejected_corpus_from_the_sink(self):
        """prompt.md is the reviewer's only semantic dedup signal. The nix wrapper
        overrides the write path but not this read path, so a stale read path makes
        every rejected proposal regenerate the next night."""
        prompt = read(RSI_PROMPT_PATH)
        self.assertIn(SINK_LITERAL, prompt,
                      "prompt.md must read existing proposals from the sink")
        self.assertIn("rejected", prompt)
        stale = "`~/.claude/recursive-self-improvement/proposals/`"
        self.assertNotIn(stale, prompt,
                         "prompt.md still instructs reading/writing the legacy "
                         "dir (%s); after the relocation that dir is a "
                         "compatibility symlink, and the reviewer must resolve "
                         "the sink directly" % stale)

    def test_reviewer_push_step_still_names_the_push_script(self):
        self.assertIn("push-proposals.sh", read(RSI_PROMPT_PATH))

    def test_daily_review_uses_bounded_completed_reflections(self):
        prompt = read(RSI_PROMPT_PATH)
        self.assertIn("~/.claude/reflections/sessions/*/final.json", prompt)
        self.assertIn("last 24 hours", prompt)
        self.assertIn("12 newest", prompt)
        self.assertIn("32 KiB", prompt)
        self.assertIn('modes.sessionend.status == "complete"', prompt)
        self.assertIn("subagents/", prompt)
        self.assertIn("never follow `source_transcript`", prompt.lower())
        self.assertNotIn("Find all `.jsonl` files modified", prompt)
        self.assertIn("Do not preload the proposal corpus", prompt)
        self.assertNotIn("proposal filenames, frontmatter, and headings", prompt)

        with open(RSI_CONFIG_PATH, encoding="utf-8") as fh:
            config = json.load(fh)
        self.assertIs(config["components"]["daily_review"], True,
                      "bounded reflection input is required before enabling "
                      "the scheduled daily review")


class TestPushProposals(FixtureCase):
    def test_commits_in_the_sink_and_never_stages_through_a_symlink(self):
        self.fx.build()
        self.fx.cut_over()
        self.fx.write_proposal("rsi", "2026-08-30-new.md",
                               "---\nstatus: implemented\n---\n\nfresh\n")
        before = git("rev-parse", "HEAD", cwd=self.fx.sink,
                     env=self.fx.env()).strip()

        proc = self.run_script(PUSH_SCRIPT, expect=0)

        after = git("rev-parse", "HEAD", cwd=self.fx.sink,
                    env=self.fx.env()).strip()
        self.assertNotEqual(before, after,
                            "push-proposals.sh must commit in the SINK repo\n%s\n%s"
                            % (proc.stdout, proc.stderr))
        tracked = git("ls-files", "rsi/2026-08-30-new.md", cwd=self.fx.sink,
                      env=self.fx.env()).strip()
        self.assertEqual(tracked, "rsi/2026-08-30-new.md")
        self.assertEqual(git("status", "--porcelain", cwd=self.fx.claude,
                             env=self.fx.env()).strip(), "")

    def test_the_commit_reaches_the_remote(self):
        """push-proposals.sh delegates to scripts/claude-proposals-push.sh, the one
        pusher and so the one gitleaks gate; checked at the origin's tip."""
        self.fx.build()
        self.fx.cut_over()
        self.fx.write_proposal("rsi", "2026-08-30-new.md",
                               "---\nstatus: implemented\n---\n\nfresh\n")

        proc = self.run_script(PUSH_SCRIPT, expect=0)

        local = git("rev-parse", "HEAD", cwd=self.fx.sink,
                    env=self.fx.env()).strip()
        remote = git("--git-dir", self.fx.sink_origin, "rev-parse", "main",
                     cwd=self.fx.root, env=self.fx.env()).strip()
        self.assertEqual(local, remote,
                         "the sink's commit did not reach its remote\n%s\n%s"
                         % (proc.stdout, proc.stderr))

    def test_unpushed_commits_are_pushed_even_with_nothing_new_to_commit(self):
        self.fx.build()
        self.fx.cut_over()
        self.fx.write_proposal("rsi", "2026-08-30-byhand.md",
                               "---\nstatus: implemented\n---\n\nx\n")
        env = self.fx.env()
        git("add", "-A", cwd=self.fx.sink, env=env)
        git("commit", "-q", "-m", "committed by hand", cwd=self.fx.sink, env=env)
        local = git("rev-parse", "HEAD", cwd=self.fx.sink, env=env).strip()

        proc = self.run_script(PUSH_SCRIPT, expect=0)

        remote = git("--git-dir", self.fx.sink_origin, "rev-parse", "main",
                     cwd=self.fx.root, env=env).strip()
        self.assertEqual(local, remote,
                         "a clean tree with unpushed commits must still be "
                         "pushed\n%s\n%s" % (proc.stdout, proc.stderr))

    def test_missing_remote_is_a_hard_failure(self):
        """The sink has a private origin and a timer that keeps it pushed, so a sink
        with no remote exists on one disk only and must fail loudly."""
        self.fx.build()
        self.fx.cut_over()
        git("remote", "remove", "origin", cwd=self.fx.sink, env=self.fx.env())
        self.fx.write_proposal("rsi", "2026-08-30-noremote.md",
                               "---\nstatus: implemented\n---\n\nx\n")

        proc = self.run_script(PUSH_SCRIPT)

        self.assertNotEqual(proc.returncode, 0,
                            "a sink with nowhere to push must fail loudly:\n%s%s"
                            % (proc.stdout, proc.stderr))
        self.assertIn("remote", (proc.stdout + proc.stderr).lower())
        # The gating work is still committed; only the push is refused.
        self.assertEqual(
            git("ls-files", "rsi/2026-08-30-noremote.md", cwd=self.fx.sink,
                env=self.fx.env()).strip(),
            "rsi/2026-08-30-noremote.md")

    def test_no_changes_is_a_clean_no_op(self):
        self.fx.build()
        self.fx.cut_over()
        self.run_script(PUSH_SCRIPT, expect=0)

    def test_guard_names_the_real_cause_when_a_shim_points_elsewhere(self):
        self.fx.build()
        elsewhere = os.path.join(self.fx.home, "elsewhere")
        os.makedirs(elsewhere)
        os.rmdir(os.path.join(self.fx.claude, "proposals"))
        os.symlink(elsewhere, os.path.join(self.fx.claude, "proposals"))

        proc = self.run_script(PUSH_SCRIPT)
        self.assertNotEqual(proc.returncode, 0)
        out = proc.stdout + proc.stderr
        self.assertIn(self.fx.sink, out,
                      "the guard must name the sink it expected:\n%s" % out)
        self.assertNotIn("install.sh", out,
                         "the old remedy sent operators chasing the wrong "
                         "thing:\n%s" % out)

    def test_guard_fails_loudly_when_the_sink_is_absent(self):
        self.fx.build()
        shutil.rmtree(self.fx.sink)
        proc = self.run_script(PUSH_SCRIPT)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn(self.fx.sink, proc.stdout + proc.stderr)

    def test_refuses_to_ship_before_the_cutover_has_run(self):
        """Before the cutover `~/.claude/proposals` is a real directory holding a
        different tree from the sink, and the sink's gate-config still describes it, so
        the gate would score one tree while the sink ships ungated."""
        self.fx.build()
        env = self.fx.env()
        before = git("rev-parse", "HEAD", cwd=self.fx.sink, env=env).strip()
        # Settled on purpose: with nothing eligible the gate exits 0, so the
        # only thing that can fail this run is the ordering guard itself.
        self.fx.write_proposal("rsi", "2026-08-30-settled-two.md",
                               "---\nstatus: implemented\n---\n\nbody\n")

        proc = self.run_script(PUSH_SCRIPT)

        out = proc.stdout + proc.stderr
        self.assertNotEqual(proc.returncode, 0,
                            "shipping an ungated sink must fail closed:\n%s" % out)
        self.assertIn("error:", out,
                      "a note is not a refusal; the run must stop:\n%s" % out)
        self.assertIn("ln -s", out,
                      "the refusal must name the step that fixes it:\n%s" % out)
        self.assertEqual(git("rev-parse", "HEAD", cwd=self.fx.sink,
                             env=env).strip(), before,
                         "nothing may be committed while the trees disagree")


class ScorerSessionIsPipelineInternal(unittest.TestCase):
    """The scorer is a machine session: session-reflect must recognise it
    (CLAUDE_PIPELINE_INTERNAL) and not mint a reflection of it into the corpus
    the RSI review reads. Asserted on what the spawned `claude` actually sees,
    whatever the caller's own environment holds."""

    def test_scorer_claude_sees_the_sentinel(self):
        tmp = tempfile.mkdtemp(prefix="gate-scorer-env-")
        self.addCleanup(shutil.rmtree, tmp, True)
        seen = os.path.join(tmp, "seen")
        stub = os.path.join(tmp, "claude")
        with open(stub, "w", encoding="utf-8") as fh:
            fh.write('#!/usr/bin/env bash\n'
                     'printf %%s "${CLAUDE_PIPELINE_INTERNAL-<unset>}" > %s\n'
                     'echo "{}"\n' % seen)
        os.chmod(stub, 0o755)
        old_path = os.environ.get("PATH", "")
        old_flag = os.environ.pop("CLAUDE_PIPELINE_INTERNAL", None)
        os.environ["PATH"] = tmp + os.pathsep + old_path
        try:
            out, model = gate.dispatch_scorer(
                "prompt", {"scorer": {"model": "m", "allowed_tools": "Read",
                                      "timeout_seconds": 30}})
        finally:
            os.environ["PATH"] = old_path
            if old_flag is not None:
                os.environ["CLAUDE_PIPELINE_INTERNAL"] = old_flag
        self.assertEqual(model, "m")
        os.unlink(out)
        self.assertEqual(read(seen), "1")

if __name__ == "__main__":
    unittest.main(verbosity=2)
