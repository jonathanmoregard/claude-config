"""The one path canonicaliser the brokers put every input path through.

A path is resolved once, by descent: from a root's fd, one component at a
time, each opened relative to the last with O_NOFOLLOW. What is checked is the
fd that descent ends on, and what is returned (dev:ino, an fd) comes from it,
so no later step resolves the name again. A directory swapped for a symlink at
any point of the walk is refused; one renamed out of the root after it was
opened stays pinned, but the agent can only move it where it already writes.
"""
from __future__ import annotations

import errno
import os
import re
import stat
from pathlib import Path

ROOTS = ("Repos", "worktrees")
MAX_PATH_CHARS = 4096
# systemd splits and unquotes path-list properties (BindPaths=, ...) and
# expands % specifiers, so a path is used only when nothing in it is special.
_PLAIN_PATH_RE = re.compile(r"/[A-Za-z0-9._@+/-]*")
_KINDS = {"dir": stat.S_ISDIR, "file": stat.S_ISREG}
_STEP = os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC


def roots(home: Path) -> list[Path]:
    return [Path(os.path.realpath(home / r)) for r in ROOTS]


# git takes a directory for a git dir only if it holds HEAD itself (setup.c,
# is_git_directory); objects and refs may live elsewhere through commondir, and
# HEAD may be a symlink. So whatever holds a HEAD entry counts.
def is_git_dir(dir_fd: int) -> bool:
    try:
        os.stat("HEAD", dir_fd=dir_fd, follow_symlinks=False)
    except (FileNotFoundError, NotADirectoryError):
        return False
    return True


def open_beneath(root: Path, rel_parts, kind: str = "dir", git_ok: bool = False) -> int:
    """An O_PATH fd on ROOT/REL_PARTS, a KIND, reached by descent from ROOT
    (opened by its realpath: no root is the agent's to rename), never through
    a symlink. Unless GIT_OK, a git directory anywhere below ROOT is refused."""
    parts = tuple(rel_parts)
    if any(p in ("", ".", "..") or "/" in p for p in parts):
        raise RuntimeError(f"{root.joinpath(*parts)} is not a plain path")
    here = Path(os.path.realpath(root))
    try:
        fd = os.open(here, _STEP | os.O_DIRECTORY)
    except OSError:
        raise RuntimeError(f"{here} cannot be opened") from None
    try:
        for i, part in enumerate(parts):
            here = here / part
            last = i == len(parts) - 1
            want = kind if last else "dir"
            try:
                child = os.open(part, _STEP | (os.O_DIRECTORY if want == "dir" else 0),
                                dir_fd=fd)
            except OSError as e:
                if e.errno == errno.ENOENT:
                    raise RuntimeError(f"{here} does not exist") from None
                if e.errno in (errno.ELOOP, errno.ENOTDIR):
                    raise RuntimeError(f"{here} is not a directory (a symlink is refused)") \
                        from None
                raise RuntimeError(f"{here} cannot be opened") from None
            os.close(fd)
            fd = child
            mode = os.fstat(fd).st_mode
            if not _KINDS[want](mode):
                raise RuntimeError(f"{here} is not a {'directory' if want == 'dir' else 'file'}"
                                   " (a symlink is refused)")
            if not git_ok and stat.S_ISDIR(mode) and is_git_dir(fd):
                raise RuntimeError(f"{here} is inside a git directory")
    except BaseException:
        os.close(fd)
        raise
    return fd


def _open_checked(raw: object, home: Path, kind: str, git_ok: bool,
                  within: list[Path] | None) -> tuple:
    """(path, O_PATH fd) of RAW: canonical()'s checks, the fd from open_beneath."""
    if not isinstance(raw, str) or not os.path.isabs(raw) or "\0" in raw \
            or len(raw) > MAX_PATH_CHARS or ".." in raw.split("/"):
        raise RuntimeError(f"{raw!r} must be an absolute path without '..'")
    path = Path(raw)
    named = [home / r for r in ROOTS] if within is None else list(within)
    match = next(((Path(os.path.realpath(r)), path.relative_to(prefix).parts)
                  for r in named for prefix in (r, Path(os.path.realpath(r)))
                  if prefix in path.parents), None)
    if match is None:
        shown = "~/Repos or ~/worktrees" if within is None else " or ".join(map(str, within))
        raise RuntimeError(f"{path} is not inside {shown}")
    root, rel = match
    real = root.joinpath(*rel)
    if not _PLAIN_PATH_RE.fullmatch(str(real)):
        raise RuntimeError(f"{str(real)!r} has characters other than [A-Za-z0-9._@+/-]")
    if not git_ok and ".git" in real.parts:
        raise RuntimeError(f"{path} is inside a git directory")
    return real, open_beneath(root, rel, kind, git_ok)


def _ident(fd: int) -> str:
    st = os.fstat(fd)
    return f"{st.st_dev}:{st.st_ino}"


def canonical(raw: object, home: Path, kind: str = "dir", git_ok: bool = False,
              within: list[Path] | None = None) -> tuple:
    """(real path, "dev:ino") of RAW, a KIND under ~/Repos or ~/worktrees
    (or under WITHIN, real directories, when a broker's policy names its own).

    RAW must name its root as given or by its realpath; below the root no
    component may be a symlink, the last one included, so the inode returned
    is the one descent reached and a later bind mount must still find. Unless
    GIT_OK, a path in or at a git directory is refused, bare ones included.
    Where the path leads is checked before whether it exists, so a refusal
    says nothing about what lies outside the roots.
    """
    real, fd = _open_checked(raw, home, kind, git_ok, within)
    try:
        return real, _ident(fd)
    finally:
        os.close(fd)


def open_pinned(path: Path | str, ident: str) -> int:
    """An O_PATH fd on PATH, a directory canonical() returned as IDENT
    ("dev:ino"), reached by descent from / through no symlink, and only while
    it is still that inode. A mount made from the fd (bwrap --ro-bind-fd)
    shows the checked directory whatever the name is swapped for later."""
    refused = RuntimeError(f"{path} is not the directory that was checked; refused")
    path = Path(path)
    if not path.is_absolute():
        raise refused
    try:
        fd = open_beneath(Path("/"), path.parts[1:], "dir", git_ok=True)
    except (RuntimeError, OSError):
        raise refused from None
    if _ident(fd) != ident:
        os.close(fd)
        raise refused
    return fd


def _pointer_text(dir_fd: int, name: str, what: str) -> str | None:
    """The text of NAME in the directory DIR_FD, a small file git reads to
    find a directory; None when there is none. Never followed through a
    symlink, and never quoted back: its content can only be a path, and a path
    made from content the agent pointed here may be a secret."""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                     dir_fd=dir_fd)
    except FileNotFoundError:
        return None
    except OSError:
        raise RuntimeError(f"{what} is not a plain file; refused") from None
    try:
        data = os.read(fd, MAX_PATH_CHARS + 1) if stat.S_ISREG(os.fstat(fd).st_mode) else None
    finally:
        os.close(fd)
    refused = RuntimeError(f"{what} is not a plain file holding a path; refused")
    if data is None or len(data) > MAX_PATH_CHARS:
        raise refused
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        raise refused from None


def _checked_dir(path: str, what: str, home: Path, within: list[Path] | None) -> tuple:
    """(path, O_PATH fd) of the git directory PATH, read from WHAT."""
    try:
        return _open_checked(path, home, "dir", True, within)
    except RuntimeError:
        # The message holds the path, made from the file's content.
        raise RuntimeError(f"{what} names a git directory that is refused (it must be a "
                           f"real directory inside the checkout roots)") from None


# A worktree's git dir outside the repo is hidden with the rest of home, so a
# broker binds it read-only for git to read; (path, "dev:ino") pairs, outermost
# only. Submodules' git dirs live inside one of these, or inside the repo. The
# git dir a `.git` file names is checked before its commondir file is read, and
# each pointer is read relative to the fd of the directory holding it: REPO_FD
# (the checkout the caller pinned) or, without one, REPO opened by descent.
def outside_git_dirs(repo: Path, home: Path, within: list[Path] | None = None,
                     repo_fd: int | None = None) -> list:
    if repo_fd is None:
        repo, fd = _open_checked(str(repo), home, "dir", True, within)
        try:
            return outside_git_dirs(repo, home, within, fd)
        finally:
            os.close(fd)
    gitfile = repo / ".git"
    try:
        if stat.S_ISDIR(os.stat(".git", dir_fd=repo_fd, follow_symlinks=False).st_mode):
            return []
    except FileNotFoundError:
        return []
    text = _pointer_text(repo_fd, ".git", str(gitfile))
    match = re.fullmatch(r"gitdir: (.+)\n?", text) if text is not None else None
    if match is None:
        return []
    found, fds = set(), []
    try:
        gitdir, fd = _checked_dir(os.path.normpath(repo / match.group(1)), str(gitfile),
                                  home, within)
        fds.append(fd)
        found.add((gitdir, _ident(fd)))
        commondir = f"the commondir file of the git directory {gitfile} names"
        common = _pointer_text(fd, "commondir", commondir)
        if common is not None and common.strip():
            path, fd = _checked_dir(os.path.normpath(gitdir / common.strip()), commondir,
                                    home, within)
            fds.append(fd)
            found.add((path, _ident(fd)))
    finally:
        for fd in fds:
            os.close(fd)
    found = sorted(f for f in found if repo not in f[0].parents)
    return [(p, i) for p, i in found if not any(q in p.parents for q, _ in found)]


# The manager resolves Bind*Paths= only when a unit starts, so a directory
# swapped for a symlink after canonical() checked it would be bound instead.
# A unit's first process therefore proves each bound path is the inode that was
# checked, from inside its own mount namespace, before anything else runs.
# Arguments: STAT PATH DEV:INO ... -- REST, STAT an absolute path so the
# unit's PATH cannot pick it; the caller defines `refuse`.
VERIFY_BINDS = r'''
stat_bin=$1; shift
while [ "$1" != -- ]; do
  if [ "$("$stat_bin" -c %d:%i -- "$1")" != "$2" ]; then
    echo "$1 is not the directory that was checked; not run"
    refuse
  fi
  shift 2
done
shift
'''


def verify_binds_args(stat_bin: str, pairs) -> list:
    if not os.path.isabs(stat_bin):
        raise RuntimeError(f"stat must be an absolute path: {stat_bin!r}")
    return [stat_bin, *(a for p, ident in pairs for a in (str(p), ident)), "--"]
