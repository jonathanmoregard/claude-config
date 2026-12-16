"""The one path canonicaliser the brokers put every input path through."""
from __future__ import annotations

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


def roots(home: Path) -> list[Path]:
    return [Path(os.path.realpath(home / r)) for r in ROOTS]


# git takes a directory for a git dir only if it holds HEAD itself (setup.c,
# is_git_directory); objects and refs may live elsewhere through commondir, and
# HEAD may be a symlink. So whatever holds a HEAD entry counts.
def is_git_dir(path: Path | str, dir_fd: int | None = None) -> bool:
    try:
        os.stat(os.path.join(path, "HEAD"), dir_fd=dir_fd, follow_symlinks=False)
    except (FileNotFoundError, NotADirectoryError):
        return False
    return True


def canonical(raw: object, home: Path, kind: str = "dir", git_ok: bool = False,
              within: list[Path] | None = None) -> tuple:
    """(real path, "dev:ino") of RAW, a KIND under ~/Repos or ~/worktrees
    (or under WITHIN, real directories, when a broker's policy names its own).

    The last component is not followed: a symlink there is refused, so the
    inode returned is the one a later bind mount must still find. Unless
    GIT_OK, a path in or at a git directory is refused, bare ones included.
    Where the path leads is checked before whether it exists, so a refusal
    says nothing about what lies outside the roots.
    """
    if not isinstance(raw, str) or not os.path.isabs(raw) or "\0" in raw \
            or len(raw) > MAX_PATH_CHARS or ".." in raw.split("/"):
        raise RuntimeError(f"{raw!r} must be an absolute path without '..'")
    path = Path(raw)
    real = Path(os.path.realpath(path.parent)) / path.name
    allowed = roots(home) if within is None else within
    root = next((r for r in allowed if r in real.parents), None)
    if root is None:
        named = "~/Repos or ~/worktrees" if within is None else " or ".join(map(str, within))
        raise RuntimeError(f"{path} is not inside {named}")
    if not _PLAIN_PATH_RE.fullmatch(str(real)):
        raise RuntimeError(f"{str(real)!r} has characters other than [A-Za-z0-9._@+/-]")
    try:
        st = os.lstat(real)
    except OSError:
        raise RuntimeError(f"{path} does not exist") from None
    if not _KINDS[kind](st.st_mode):
        raise RuntimeError(f"{path} is not a {'directory' if kind == 'dir' else 'file'}"
                           " (a symlink is refused)")
    if not git_ok and (".git" in path.parts or ".git" in real.parts or any(
            is_git_dir(p) for p in (real, *real.parents) if root in p.parents)):
        raise RuntimeError(f"{path} is inside a git directory")
    return real, f"{st.st_dev}:{st.st_ino}"


def open_pinned(path: Path | str, ident: str) -> int:
    """An O_PATH fd on PATH, a directory canonical() returned as IDENT
    ("dev:ino"), only while PATH is still that inode and no symlink. The name
    is resolved here once: a mount made from the fd (bwrap --ro-bind-fd)
    shows the checked directory whatever the name is swapped for later."""
    refused = RuntimeError(f"{path} is not the directory that was checked; refused")
    try:
        fd = os.open(path, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        raise refused from None
    st = os.fstat(fd)
    if f"{st.st_dev}:{st.st_ino}" != ident:
        os.close(fd)
        raise refused
    return fd


def _pointer_text(path: Path, what: str) -> str | None:
    """The text of PATH, a small file git reads to find a directory; None
    when there is none. Never followed through a symlink, and never quoted
    back: its content can only be a path, and a path made from content the
    agent pointed here may be a secret."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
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


def _checked_dir(path: Path, what: str, home: Path, within: list[Path] | None) -> tuple:
    try:
        return canonical(str(path), home, git_ok=True, within=within)
    except RuntimeError:
        # canonical's message holds the path, made from the file's content.
        raise RuntimeError(f"{what} names a git directory that is refused (it must be a "
                           f"real directory inside the checkout roots)") from None


# A worktree's git dir outside the repo is hidden with the rest of home, so a
# broker binds it read-only for git to read; (path, "dev:ino") pairs, outermost
# only. Submodules' git dirs live inside one of these, or inside the repo. The
# git dir a `.git` file names is checked before its commondir file is read.
def outside_git_dirs(repo: Path, home: Path, within: list[Path] | None = None) -> list:
    gitfile = repo / ".git"
    if os.path.isdir(gitfile) and not os.path.islink(gitfile):
        return []
    text = _pointer_text(gitfile, str(gitfile))
    match = re.fullmatch(r"gitdir: (.+)\n?", text) if text is not None else None
    if match is None:
        return []
    gitdir = _checked_dir(Path(os.path.realpath(repo / match.group(1))), str(gitfile),
                          home, within)
    commondir = f"the commondir file of the git directory {gitfile} names"
    common = _pointer_text(gitdir[0] / "commondir", commondir)
    found = {gitdir}
    if common is not None and common.strip():
        found.add(_checked_dir(Path(os.path.realpath(gitdir[0] / common.strip())), commondir,
                               home, within))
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
