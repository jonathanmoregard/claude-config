"""The git broker clears the config.lock placeholder the Bash sandbox leaves behind.

Claude Code's sandbox mounts read-only placeholders over the session
repository's ``.git/config`` and ``.git/config.lock`` and leaves the
``config.lock`` mount target on the host: an empty regular file nobody may
write (mode 0444). Every later host-side ``git config`` write then fails with
"File exists". Right before each of its own config writes the broker removes
exactly that file. git creates every lock it holds writable by its owner, so a
writable empty lock, a lock with content, a symlink or a directory belongs to
someone and stays.
"""

from __future__ import annotations

import importlib.util
import pathlib
import subprocess
import sys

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

NOTE = "removed the config.lock placeholder"


def _identity(common: pathlib.Path):
    return server._GitIdentity(
        worktree=common.parent, git_dir=common, common_dir=common, linked=False
    )


def _placeholder(lock: pathlib.Path) -> None:
    """Leave the sandbox's placeholder: empty, read-only for everyone."""
    lock.touch(mode=0o444)


def _git_lock(lock: pathlib.Path, content: str = "") -> None:
    """Leave a lock as git makes it: writable by its owner, empty for the
    instant before git writes the new config into it."""
    lock.touch(mode=0o644)
    if content:
        lock.write_text(content)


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


def _set_branch_section(repo: pathlib.Path, branch: str) -> None:
    for key, value in ((f"branch.{branch}.remote", "origin"),
                       (f"branch.{branch}.merge", f"refs/heads/{branch}")):
        subprocess.run(["git", "-C", str(repo), "config", "--local", key, value], check=True)


# --- the rule ---------------------------------------------------------------


def test_the_placeholder_is_removed_and_noted(tmp_path):
    lock = tmp_path / "config.lock"
    _placeholder(lock)
    note = server._drop_sandbox_lock_placeholder(_identity(tmp_path))
    assert not lock.exists()
    assert NOTE in note


def test_a_live_git_lock_still_empty_stays(tmp_path):
    lock = tmp_path / "config.lock"
    _git_lock(lock)
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
    assert lock.exists()


@pytest.mark.parametrize("mode", [0o200, 0o020, 0o002])
def test_any_write_bit_makes_the_lock_someones(tmp_path, mode):
    lock = tmp_path / "config.lock"
    lock.touch()
    lock.chmod(mode)
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
    assert lock.exists()


def test_a_lock_with_content_stays(tmp_path):
    lock = tmp_path / "config.lock"
    _git_lock(lock, "[core]\n")
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
    assert lock.read_text() == "[core]\n"


def test_a_read_only_lock_with_content_is_not_the_placeholder(tmp_path):
    lock = tmp_path / "config.lock"
    lock.write_text("[core]\n")
    lock.chmod(0o444)
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
    assert lock.read_text() == "[core]\n"


def test_a_symlink_named_config_lock_stays(tmp_path):
    _placeholder(tmp_path / "empty")
    (tmp_path / "config.lock").symlink_to(tmp_path / "empty")
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
    assert (tmp_path / "config.lock").is_symlink()
    assert (tmp_path / "empty").exists()


def test_a_directory_named_config_lock_stays(tmp_path):
    (tmp_path / "config.lock").mkdir()
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
    assert (tmp_path / "config.lock").is_dir()


def test_no_lock_is_nothing_to_do(tmp_path):
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""


def test_a_placeholder_another_broker_removed_first_is_not_noted(tmp_path, monkeypatch):
    lock = tmp_path / "config.lock"
    _placeholder(lock)
    real_unlink = pathlib.Path.unlink

    def someone_else_got_there_first(self, missing_ok=False):
        real_unlink(self)
        real_unlink(self)  # the second broker's unlink: the file is gone

    monkeypatch.setattr(pathlib.Path, "unlink", someone_else_got_there_first)
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
    assert not lock.exists()


def test_a_placeholder_that_cannot_be_removed_is_reported(tmp_path):
    lock = tmp_path / "config.lock"
    _placeholder(lock)
    tmp_path.chmod(0o555)  # the directory refuses the unlink
    try:
        note = server._drop_sandbox_lock_placeholder(_identity(tmp_path))
    finally:
        tmp_path.chmod(0o755)
    assert "placeholder left by the sandbox not removed" in note
    assert lock.exists()


# --- the wiring: real git, real config file ---------------------------------


def test_set_upstream_clears_the_placeholder_and_records_both_keys(tmp_path):
    repo = _repo(tmp_path)
    _placeholder(repo / ".git" / "config.lock")
    ok, note = server._set_upstream(_identity(repo / ".git"), "feat/x", POLICY)
    assert ok, note
    assert NOTE in note
    assert "upstream set: feat/x -> origin/feat/x" in note
    assert _branch_keys(repo, "feat/x") == [
        "branch.feat/x.remote", "origin", "branch.feat/x.merge", "refs/heads/feat/x",
    ]


def test_set_upstream_clears_a_placeholder_put_back_between_its_two_writes(tmp_path, monkeypatch):
    repo = _repo(tmp_path)
    lock = repo / ".git" / "config.lock"
    real = server._run_git_discovery

    def a_sandboxed_command_ran_in_between(argv, policy):
        proc = real(argv, policy)
        _placeholder(lock)
        return proc

    monkeypatch.setattr(server, "_run_git_discovery", a_sandboxed_command_ran_in_between)
    ok, note = server._set_upstream(_identity(repo / ".git"), "feat/x", POLICY)
    assert ok, note
    assert note.count(NOTE) == 1
    assert _branch_keys(repo, "feat/x") == [
        "branch.feat/x.remote", "origin", "branch.feat/x.merge", "refs/heads/feat/x",
    ]


@pytest.mark.parametrize("content", ["", "[core]\n"])
def test_set_upstream_leaves_a_live_git_lock_and_reports_the_failed_write(tmp_path, content):
    repo = _repo(tmp_path)
    lock = repo / ".git" / "config.lock"
    _git_lock(lock, content)
    ok, note = server._set_upstream(_identity(repo / ".git"), "feat/x", POLICY)
    assert not ok
    assert "recording upstream failed" in note
    assert "removed" not in note
    assert lock.read_text() == content
    assert _branch_keys(repo, "feat/x") == []


def test_branch_delete_reconciliation_clears_the_placeholder_and_notes_it(tmp_path):
    repo = _repo(tmp_path)
    _set_branch_section(repo, "feat/y")
    _placeholder(repo / ".git" / "config.lock")
    rc, err = server._finish_branch_operation(
        _identity(repo / ".git"), {"action": "delete", "branch": "feat/y"}, POLICY, 0, ""
    )
    assert rc == 0, err
    assert NOTE in err
    assert "branch deleted" in err
    assert _branch_keys(repo, "feat/y") == []


def test_branch_rename_reconciliation_clears_the_placeholder_and_notes_it(tmp_path):
    repo = _repo(tmp_path)
    subprocess.run(["git", "-C", str(repo), "commit", "-q", "--allow-empty", "-m", "root"], check=True)
    subprocess.run(["git", "-C", str(repo), "branch", "feat/new"], check=True)
    _set_branch_section(repo, "feat/old")
    _placeholder(repo / ".git" / "config.lock")
    rc, err = server._finish_branch_operation(
        _identity(repo / ".git"),
        {"action": "rename", "branch": "feat/old", "new_branch": "feat/new"},
        POLICY, 0, "",
    )
    assert rc == 0, err
    assert NOTE in err
    assert _branch_keys(repo, "feat/old") == []
    assert _branch_keys(repo, "feat/new") == [
        "branch.feat/new.remote", "origin", "branch.feat/new.merge", "refs/heads/feat/old",
    ]
