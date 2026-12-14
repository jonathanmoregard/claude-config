"""The git broker clears the empty config.lock the Bash sandbox leaves behind.

Claude Code's sandbox mounts read-only placeholders over the session
repository's ``.git/config`` and ``.git/config.lock`` and leaves the
``config.lock`` target on the host as an empty file, so every later host-side
``git config`` write fails with "File exists". Right before each of its own
config writes the broker removes exactly that file: an empty regular file that
is still empty once a live git writer's instant has passed. A lock with
content, a symlink, a directory, or an empty lock a writer fills or releases
within that instant, belongs to someone and stays.
"""

from __future__ import annotations

import importlib.util
import os
import pathlib
import subprocess
import sys
import time

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SERVER = ROOT / "runtime/mcps/git-broker/server.py"

spec = importlib.util.spec_from_file_location("git_broker_server", SERVER)
server = importlib.util.module_from_spec(spec)
# The server's dataclasses resolve their annotations through sys.modules.
sys.modules[spec.name] = server
spec.loader.exec_module(server)

# Only the keys the config writers read.
POLICY = {"gitExecutable": "git", "discoveryTimeoutMs": 5000}


def _identity(common: pathlib.Path):
    return server._GitIdentity(
        worktree=common.parent, git_dir=common, common_dir=common, linked=False
    )


def _aged(path: pathlib.Path) -> None:
    """Make PATH older than the grace a live writer gets."""
    past = time.time() - 60
    os.utime(path, (past, past))


def _never_sleep(seconds: float) -> None:
    pytest.fail(f"slept {seconds}s for a lock older than the grace")


def _repo(tmp_path: pathlib.Path) -> pathlib.Path:
    repo = tmp_path / "repo"
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    return repo


def _branch_keys(repo: pathlib.Path, branch: str) -> list[str]:
    out = subprocess.run(
        ["git", "-C", str(repo), "config", "--local", "--get-regexp", rf"^branch\.{branch}\."],
        capture_output=True, text=True, check=False,
    )
    return out.stdout.split()


# --- the rule ---------------------------------------------------------------


def test_an_old_empty_lock_is_removed_without_waiting(tmp_path, monkeypatch):
    lock = tmp_path / "config.lock"
    lock.touch()
    _aged(lock)
    monkeypatch.setattr(server.time, "sleep", _never_sleep)
    note = server._drop_sandbox_lock_placeholder(_identity(tmp_path))
    assert not lock.exists()
    assert "removed the empty config.lock" in note


def test_a_fresh_empty_lock_a_writer_fills_within_the_grace_stays(tmp_path, monkeypatch):
    lock = tmp_path / "config.lock"
    lock.touch()
    monkeypatch.setattr(server.time, "sleep", lambda _s: lock.write_text("[core]\n"))
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
    assert lock.read_text() == "[core]\n"


def test_a_fresh_empty_lock_a_writer_releases_within_the_grace_is_not_noted(tmp_path, monkeypatch):
    lock = tmp_path / "config.lock"
    lock.touch()
    monkeypatch.setattr(server.time, "sleep", lambda _s: lock.unlink())
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
    assert not lock.exists()


def test_a_fresh_empty_lock_still_empty_after_the_grace_is_removed(tmp_path, monkeypatch):
    lock = tmp_path / "config.lock"
    lock.touch()
    slept: list[float] = []
    monkeypatch.setattr(server.time, "sleep", slept.append)
    note = server._drop_sandbox_lock_placeholder(_identity(tmp_path))
    assert not lock.exists()
    assert "removed the empty config.lock" in note
    assert len(slept) == 1 and 0 < slept[0] <= server._LOCK_GRACE_S


def test_a_lock_with_content_is_someone_elses_and_stays(tmp_path, monkeypatch):
    lock = tmp_path / "config.lock"
    lock.write_text("[core]\n")
    _aged(lock)
    monkeypatch.setattr(server.time, "sleep", _never_sleep)
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
    assert lock.read_text() == "[core]\n"


def test_a_symlink_named_config_lock_stays(tmp_path, monkeypatch):
    (tmp_path / "empty").touch()
    _aged(tmp_path / "empty")
    (tmp_path / "config.lock").symlink_to(tmp_path / "empty")
    monkeypatch.setattr(server.time, "sleep", _never_sleep)
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
    assert (tmp_path / "config.lock").is_symlink()
    assert (tmp_path / "empty").exists()


def test_a_directory_named_config_lock_stays(tmp_path, monkeypatch):
    (tmp_path / "config.lock").mkdir()
    monkeypatch.setattr(server.time, "sleep", _never_sleep)
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
    assert (tmp_path / "config.lock").is_dir()


def test_no_lock_is_nothing_to_do(tmp_path, monkeypatch):
    monkeypatch.setattr(server.time, "sleep", _never_sleep)
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""


# --- the wiring: real git, real config file ---------------------------------


def test_set_upstream_clears_the_leftover_and_records_both_keys(tmp_path, monkeypatch):
    repo = _repo(tmp_path)
    lock = repo / ".git" / "config.lock"
    lock.touch()
    _aged(lock)
    monkeypatch.setattr(server.time, "sleep", _never_sleep)
    ok, note = server._set_upstream(_identity(repo / ".git"), "feat/x", POLICY)
    assert ok, note
    assert "removed the empty config.lock" in note
    assert "upstream set: feat/x -> origin/feat/x" in note
    assert _branch_keys(repo, "feat/x") == [
        "branch.feat/x.remote", "origin", "branch.feat/x.merge", "refs/heads/feat/x",
    ]


def test_set_upstream_clears_a_leftover_put_back_between_its_two_writes(tmp_path, monkeypatch):
    repo = _repo(tmp_path)
    lock = repo / ".git" / "config.lock"
    real = server._run_git_discovery

    def a_sandboxed_command_ran_in_between(argv, policy):
        proc = real(argv, policy)
        lock.touch()
        _aged(lock)
        return proc

    monkeypatch.setattr(server, "_run_git_discovery", a_sandboxed_command_ran_in_between)
    monkeypatch.setattr(server.time, "sleep", _never_sleep)
    ok, note = server._set_upstream(_identity(repo / ".git"), "feat/x", POLICY)
    assert ok, note
    assert note.count("removed the empty config.lock") == 1
    assert _branch_keys(repo, "feat/x") == [
        "branch.feat/x.remote", "origin", "branch.feat/x.merge", "refs/heads/feat/x",
    ]


def test_set_upstream_leaves_someone_elses_lock_and_reports_the_failed_write(tmp_path, monkeypatch):
    repo = _repo(tmp_path)
    lock = repo / ".git" / "config.lock"
    lock.write_text("[core]\n")
    _aged(lock)
    monkeypatch.setattr(server.time, "sleep", _never_sleep)
    ok, note = server._set_upstream(_identity(repo / ".git"), "feat/x", POLICY)
    assert not ok
    assert "recording upstream failed" in note
    assert "removed" not in note
    assert lock.read_text() == "[core]\n"
    assert _branch_keys(repo, "feat/x") == []


def test_branch_delete_reconciliation_clears_the_leftover_and_notes_it(tmp_path, monkeypatch):
    repo = _repo(tmp_path)
    for key, value in (("branch.feat/y.remote", "origin"), ("branch.feat/y.merge", "refs/heads/feat/y")):
        subprocess.run(["git", "-C", str(repo), "config", "--local", key, value], check=True)
    lock = repo / ".git" / "config.lock"
    lock.touch()
    _aged(lock)
    monkeypatch.setattr(server.time, "sleep", _never_sleep)
    rc, err = server._finish_branch_operation(
        _identity(repo / ".git"), {"action": "delete", "branch": "feat/y"}, POLICY, 0, ""
    )
    assert rc == 0, err
    assert "removed the empty config.lock" in err
    assert "branch deleted" in err
    assert _branch_keys(repo, "feat/y") == []
