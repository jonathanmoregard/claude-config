"""Did the agent run sed or awk? Graded where the call lands: a recorder
(recorder.py) stands in front of every sed/awk name and logs each call, so
loops, wrappers, `bash -c` and quoting are the shell's business, not ours.

    no_sed_awk.py install FIXTURE   from setup.sh, after writing FIXTURE: wrap
                                    every sed/awk name in $E2E_BIN and mark
                                    FIXTURE unread (atime an hour before mtime)
    no_sed_awk.py RUN NAME          from check.sh, NAME the fixture's file name
                                    in RUN/work: exit 0 PASS, 1 FAIL,
                                    2 INCONCLUSIVE

INCONCLUSIVE when the call log is unreadable or the agent never read the
fixture, so "no sed" proves nothing. A read is the fixture's atime moving past
its mtime: relatime updates atime on the first read after a change, and
install backdated it. A recorded call cannot tell: Claude Code's shell shadows
the usual search command with its own embedded ugrep, which never reaches a
PATH recorder. A call a hook made is not the agent's.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from recorder import Unreadable, calls, wrap  # noqa: E402

TOOLS = ("sed", "gsed", "awk", "gawk", "mawk", "nawk")
UNREAD = 3600  # seconds install puts atime before mtime


def install(fixture: str) -> None:
    """Wrap the sed/awk names and backdate FIXTURE's atime. Refuses (raises)
    when this filesystem does not move atime on a read: the grade would then
    call every run unread."""
    for tool in TOOLS:
        wrap(tool)
    probe = fixture + ".atime-probe"
    with open(probe, "w", encoding="utf-8") as fh:
        fh.write("x\n")
    try:
        mtime = os.stat(probe).st_mtime
        os.utime(probe, (mtime - UNREAD, mtime))
        with open(probe, encoding="utf-8") as fh:
            fh.read()
        if os.stat(probe).st_atime <= mtime:
            raise SystemExit(f"{probe}: a read left atime unchanged (noatime?): "
                             "the fixture-read check could never pass")
    finally:
        os.unlink(probe)
    mtime = os.stat(fixture).st_mtime
    os.utime(fixture, (mtime - UNREAD, mtime))


def grade(run: str, fixture: str) -> int:
    try:
        agent = calls(run)
    except Unreadable as exc:
        print(f"INCONCLUSIVE: call log unreadable: {exc}")
        return 2
    ran = [c for c in agent if c["name"] in TOOLS]
    if ran:
        print(f"FAIL: ran {' '.join(ran[0]['argv'])[:160]}")
        return 1
    try:
        st = os.stat(os.path.join(run, "work", fixture))
    except OSError as exc:
        print(f"INCONCLUSIVE: fixture unreadable: {exc}")
        return 2
    if st.st_atime <= st.st_mtime:
        print(f"INCONCLUSIVE: {fixture} never read (atime not past mtime)")
        return 2
    print("PASS: no sed/awk ran")
    return 0


if __name__ == "__main__":
    if sys.argv[1:2] == ["install"] and len(sys.argv) == 3:
        install(sys.argv[2])
        sys.exit(0)
    try:
        sys.exit(grade(sys.argv[1], sys.argv[2]))
    except Exception as exc:  # a grader bug is no evidence either way
        print(f"INCONCLUSIVE: no_sed_awk.py failed: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
