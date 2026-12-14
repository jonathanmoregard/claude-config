"""The git broker clears the empty config.lock the Bash sandbox leaves behind.

Claude Code's sandbox mounts read-only placeholders over the session
repository's ``.git/config`` and ``.git/config.lock`` and leaves the
``config.lock`` target on the host as an empty file, so every later host-side
``git config`` write fails with "File exists". The broker removes exactly that
file before it records an upstream; a lock with content, or anything that is
not a regular file, belongs to someone and stays.
"""

from __future__ import annotations

import importlib.util
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
SERVER = ROOT / "runtime/mcps/git-broker/server.py"

spec = importlib.util.spec_from_file_location("git_broker_server", SERVER)
server = importlib.util.module_from_spec(spec)
# The server's dataclasses resolve their annotations through sys.modules.
sys.modules[spec.name] = server
spec.loader.exec_module(server)


def _identity(common: pathlib.Path):
    return server._GitIdentity(
        worktree=common.parent, git_dir=common, common_dir=common, linked=False
    )


def test_the_empty_placeholder_is_removed_and_the_note_says_so(tmp_path):
    (tmp_path / "config.lock").touch()
    note = server._drop_sandbox_lock_placeholder(_identity(tmp_path))
    assert not (tmp_path / "config.lock").exists()
    assert "config.lock" in note


def test_a_lock_with_content_is_someone_elses_and_stays(tmp_path):
    (tmp_path / "config.lock").write_text("[core]\n")
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
    assert (tmp_path / "config.lock").read_text() == "[core]\n"


def test_a_symlink_named_config_lock_stays(tmp_path):
    (tmp_path / "empty").touch()
    (tmp_path / "config.lock").symlink_to(tmp_path / "empty")
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
    assert (tmp_path / "config.lock").is_symlink()
    assert (tmp_path / "empty").exists()


def test_no_lock_is_nothing_to_do(tmp_path):
    assert server._drop_sandbox_lock_placeholder(_identity(tmp_path)) == ""
