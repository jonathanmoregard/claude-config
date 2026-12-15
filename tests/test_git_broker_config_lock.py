"""The git broker clears the config.lock placeholder the Bash sandbox leaves behind.

Claude Code's sandbox mounts read-only placeholders over the session
repository's ``.git/config`` and ``.git/config.lock`` and leaves the
``config.lock`` mount target on the host: an empty regular file nobody may
write (mode 0444). Every later host-side ``git config`` write then fails with
"File exists". Right before each of its own config writes the broker removes
exactly that file. git creates every lock it holds writable by its owner, so a
writable empty lock, a lock with content, a symlink or a directory belongs to
someone and stays.

Two things blunt that signature, and the broker answers both. A repository
whose ``.git/config`` nobody may write makes git copy that mode onto its own
live lock before filling it, so there the signature proves nothing and the lock
stays. And judging the lock and unlinking it are two steps by name, so both,
and the write after them, run under the lock every broker takes on the common
git directory: no other broker clears the placeholder and takes the name with
its own live lock in between.
"""

from __future__ import annotations

import errno
import fcntl
import importlib.util
import os
import pathlib
import subprocess
import sys
import threading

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
    # The rename case commits; a CI runner has no identity of its own.
    for key, value in (("user.name", "test"), ("user.email", "test@example.invalid")):
        subprocess.run(["git", "-C", str(repo), "config", "--local", key, value], check=True)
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


def test_a_placeholder_removed_by_hand_first_is_not_noted(tmp_path, monkeypatch):
    lock = tmp_path / "config.lock"
    _placeholder(lock)
    real_unlink = pathlib.Path.unlink

    def someone_else_got_there_first(self, missing_ok=False):
        real_unlink(self)
        real_unlink(self)  # the broker's unlink: the file is gone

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


# --- a config nobody may write ----------------------------------------------
#
# ``git config`` creates its lock, copies the config file's mode onto it, and
# only then writes the new contents in, so a repository whose ``.git/config``
# nobody may write has a window in which its own live lock is empty and
# unwritable: the placeholder's signature exactly. There the signature proves
# nothing and the lock stays.


def _read_only_config(common: pathlib.Path) -> pathlib.Path:
    config = common / "config"
    if not config.exists():
        config.write_text("[core]\n\trepositoryformatversion = 0\n")
    config.chmod(0o444)
    return config


def test_an_empty_unwritable_lock_stays_when_the_config_is_unwritable_too(tmp_path):
    _read_only_config(tmp_path)
    lock = tmp_path / "config.lock"
    _placeholder(lock)
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
    assert lock.exists()


def test_the_placeholder_goes_when_the_config_keeps_a_write_bit(tmp_path):
    (tmp_path / "config").touch(mode=0o644)
    lock = tmp_path / "config.lock"
    _placeholder(lock)
    assert NOTE in server._drop_sandbox_lock_placeholder(_identity(tmp_path))
    assert not lock.exists()


@pytest.mark.parametrize("mode", [0o200, 0o020, 0o002])
def test_one_write_bit_on_the_config_is_enough_to_judge_the_lock(tmp_path, mode):
    """git copies the whole mode, so a config with any write bit cannot produce
    the placeholder's signature; only a config with none of them can."""
    (tmp_path / "config").touch()
    (tmp_path / "config").chmod(mode)
    _placeholder(tmp_path / "config.lock")
    assert NOTE in server._drop_sandbox_lock_placeholder(_identity(tmp_path))
    assert not (tmp_path / "config.lock").exists()


def test_set_upstream_leaves_the_lock_of_a_repository_whose_config_is_read_only(tmp_path):
    repo = _repo(tmp_path)
    _read_only_config(repo / ".git")
    lock = repo / ".git" / "config.lock"
    _placeholder(lock)  # indistinguishable from this repository's own live lock
    ok, note = server._set_upstream(_identity(repo / ".git"), "feat/x", POLICY)
    assert not ok
    assert "recording upstream failed" in note
    assert "removed" not in note
    assert lock.exists()
    assert _branch_keys(repo, "feat/x") == []


def test_set_upstream_still_writes_a_read_only_config(tmp_path):
    """The guard costs nothing when there is no leftover: git rewrites a
    read-only config through the directory, as it always has."""
    repo = _repo(tmp_path)
    config = _read_only_config(repo / ".git")
    ok, note = server._set_upstream(_identity(repo / ".git"), "feat/x", POLICY)
    assert ok, note
    assert "upstream set: feat/x -> origin/feat/x" in note
    assert _branch_keys(repo, "feat/x") == [
        "branch.feat/x.remote", "origin", "branch.feat/x.merge", "refs/heads/feat/x",
    ]
    assert not (config.stat().st_mode & 0o222)  # git kept the mode it copied


# --- the repository lock -----------------------------------------------------
#
# The broker judges the lock by name and unlinks it by name, and no unlink
# takes an inode to match. So the check, the unlink and the write run under
# flock(2) on the common git directory, which every broker takes: another
# broker cannot clear the placeholder and take the name with its own live lock
# in between.


def _another_broker_could_take(common: pathlib.Path) -> bool:
    """Whether a second opener of the directory would get the lock right now."""
    fd = os.open(common, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return False
    finally:
        os.close(fd)
    return True


def test_the_lock_is_held_from_the_check_through_each_write(tmp_path, monkeypatch):
    repo = _repo(tmp_path)
    common = repo / ".git"
    lock = common / "config.lock"
    _placeholder(lock)
    seen: list[tuple[bool, bool]] = []
    real = server._run_git_discovery

    def another_broker_probes_during_the_write(argv, policy):
        seen.append((_another_broker_could_take(common), lock.exists()))
        return real(argv, policy)

    monkeypatch.setattr(server, "_run_git_discovery", another_broker_probes_during_the_write)
    ok, note = server._set_upstream(_identity(common), "feat/x", POLICY)
    assert ok, note
    assert seen == [(False, False), (False, False)]  # locked out, placeholder already gone
    assert _another_broker_could_take(common)  # and released afterwards


def test_a_broker_waits_for_the_one_holding_the_repository(tmp_path):
    """The other broker is mid-write: it cleared the placeholder and its git
    holds a live lock. This broker waits instead of judging that lock, and
    after the other one's commit it writes with nothing in its way."""
    repo = _repo(tmp_path)
    common = repo / ".git"
    lock = common / "config.lock"
    # git itself waits about a second for a lock to clear before it fails, which
    # would hide a broker that did not wait: this repository's git fails at once.
    subprocess.run(
        ["git", "-C", str(repo), "config", "--local", "core.configLockTimeout", "0"],
        check=True,
    )
    config_text = (common / "config").read_text()
    _placeholder(lock)
    held = os.open(common, os.O_RDONLY | os.O_DIRECTORY)
    fcntl.flock(held, fcntl.LOCK_EX)
    lock.unlink()
    _git_lock(lock, config_text + "[other]\n\tbroker = 1\n")
    result: dict[str, object] = {}

    def this_broker() -> None:
        ok, note = server._set_upstream(_identity(common), "feat/x", POLICY)
        result.update(ok=ok, note=note)

    worker = threading.Thread(target=this_broker)
    worker.start()
    worker.join(timeout=1.0)
    assert worker.is_alive(), result  # still waiting on the lock
    assert lock.read_text().endswith("broker = 1\n")  # the live lock was not touched
    lock.replace(common / "config")  # the other broker's git commits ...
    os.close(held)  # ... and its broker lets go
    worker.join(timeout=10.0)
    assert result.get("ok"), result
    assert NOTE not in str(result["note"])  # nothing was left for this one to clear
    assert "[other]" in (common / "config").read_text()
    assert _branch_keys(repo, "feat/x") == [
        "branch.feat/x.remote", "origin", "branch.feat/x.merge", "refs/heads/feat/x",
    ]


def test_a_holder_that_never_lets_go_costs_a_bounded_wait_not_a_hang(tmp_path, monkeypatch):
    """Only a broker should hold the directory, for one bounded git run. A
    holder past that bound is frozen or foreign: the broker stops waiting,
    leaves the placeholder and lets the write report."""
    repo = _repo(tmp_path)
    common = repo / ".git"
    lock = common / "config.lock"
    _placeholder(lock)
    # The bound is the policy's git timeout; shortening that here would also
    # cap the git run and fail the test on a slow machine, so only the wait is
    # shortened, and git keeps its whole timeout.
    real_wait = server._flock_within
    monkeypatch.setattr(server, "_flock_within", lambda fd, seconds: real_wait(fd, 0.2))
    held = os.open(common, os.O_RDONLY | os.O_DIRECTORY)
    fcntl.flock(held, fcntl.LOCK_EX)
    try:
        ok, note = server._set_upstream(_identity(common), "feat/x", POLICY)
    finally:
        os.close(held)
    assert not ok
    assert "repository not locked for the config write (waited 0.2s" in note
    assert "recording upstream failed" in note
    assert lock.exists()
    assert _branch_keys(repo, "feat/x") == []


def test_without_the_lock_the_placeholder_stays_and_the_write_reports(tmp_path, monkeypatch):
    repo = _repo(tmp_path)
    lock = repo / ".git" / "config.lock"
    _placeholder(lock)

    def no_locks_here(fd, operation):
        raise OSError(errno.ENOLCK, "No locks available")

    monkeypatch.setattr(server.fcntl, "flock", no_locks_here)
    ok, note = server._set_upstream(_identity(repo / ".git"), "feat/x", POLICY)
    assert not ok
    assert "repository not locked for the config write" in note
    assert "recording upstream failed" in note
    assert lock.exists()
    assert _branch_keys(repo, "feat/x") == []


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
        _identity(repo / ".git"), {"action": "delete", "branch": "feat/y"}, POLICY, 0, "",
        (True, False),  # feat/y existed when git ran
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
        POLICY, 0, "", (True, False),  # feat/old existed, feat/new did not; git moved the ref
    )
    assert rc == 0, err
    assert NOTE in err
    assert _branch_keys(repo, "feat/old") == []
    assert _branch_keys(repo, "feat/new") == [
        "branch.feat/new.remote", "origin", "branch.feat/new.merge", "refs/heads/feat/old",
    ]


def test_a_failed_rename_over_an_orphaned_section_is_not_reconciled(tmp_path):
    """feat/old has no ref, only a stale config section, and feat/new exists.
    git refuses the rename, and the refs afterwards (old absent, new present)
    look exactly like a rename that worked. Only the state before the run
    tells them apart: the orphan stays where it is and git's status stands."""
    repo = _repo(tmp_path)
    subprocess.run(["git", "-C", str(repo), "commit", "-q", "--allow-empty", "-m", "root"], check=True)
    subprocess.run(["git", "-C", str(repo), "branch", "feat/new"], check=True)
    _set_branch_section(repo, "feat/old")
    request = {"action": "rename", "branch": "feat/old", "new_branch": "feat/new"}
    before = server._branch_refs_before(_identity(repo / ".git"), request, POLICY)
    assert before == (False, True)
    rc, err = server._finish_branch_operation(
        _identity(repo / ".git"), request, POLICY, 128,
        "fatal: a branch named 'feat/new' already exists", before,
    )
    assert rc == 128
    assert "branch renamed" not in err
    assert _branch_keys(repo, "feat/new") == []
    assert _branch_keys(repo, "feat/old") == [
        "branch.feat/old.remote", "origin", "branch.feat/old.merge", "refs/heads/feat/old",
    ]


def test_deleting_a_branch_that_never_existed_keeps_gits_failure(tmp_path):
    repo = _repo(tmp_path)
    _set_branch_section(repo, "feat/y")
    request = {"action": "delete", "branch": "feat/y"}
    before = server._branch_refs_before(_identity(repo / ".git"), request, POLICY)
    assert before == (False, False)
    rc, err = server._finish_branch_operation(
        _identity(repo / ".git"), request, POLICY, 1, "error: branch 'feat/y' not found", before
    )
    assert rc == 1
    assert "branch deleted" not in err
    assert _branch_keys(repo, "feat/y") == [
        "branch.feat/y.remote", "origin", "branch.feat/y.merge", "refs/heads/feat/y",
    ]
