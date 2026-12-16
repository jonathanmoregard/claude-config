#!/usr/bin/env python3
"""The git half of an ARTL review: what range is reviewed, and what the
reviewer is shown of it.

    prepare.py CHECKOUT [--verify DIR DEV:INO]... [--from REV] [--to REV]
               [--since SHA] [--resume]

Prints one JSON object: {"top", "repo", "branch", "from", "to", "diff"
(full | summary), "section" (the text that follows the capsule), "quotable"
(the stripped lines of every changed file at both ends, which an honest
capsule may quote), "claude_md" (the checkout has a CLAUDE.md file)}. A
refusal is exit 2 with its reason on stderr.

The range is from..to: --from, else --since (where a resumed session's last
round ended), else where the branch leaves its base; --to defaults to HEAD. An
empty range is refused unless --resume (a resumed round may have nothing new).
The diff is `git diff --submodule=log`, so a deletion and a binary show like
any change and a submodule pin move shows as the commits it brings in or
drops; a checkout lacking those commits is refused (`git submodule update
--init` first). A diff over MAX_DIFF_CHARS is refused for a single commit
(split it) and sent as a file-level summary for a range of several.

Each --verify DIR must still be the inode DEV:INO, checked before git runs:
the broker checked the directories it binds into the jail, but bwrap binds by
path, so one swapped between that check and the jail's start would be read
instead (broker_paths.VERIFY_BINDS does the same for the jobs broker).

The checkout is the agent's to write, and git runs programs its config names
(gpg.program under log.showSignature, a textconv driver, core.fsmonitor). So
the artl broker runs this file in a bubblewrap jail that sees the checkout,
its git dirs and the nix store read-only, with no home, network or writable
path, and this file also overrides what config could make git run. Stdlib
only; artl_gate is imported from beside this file (the jail) or from
runtime/hooks.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent.parent / "hooks")]  # /artl in the jail has no grandparent
import artl_gate as g  # noqa: E402

# About 50k tokens of diff, leaving the reviewer room to read around it.
MAX_DIFF_CHARS = 200_000
MAX_LOG_LINES = 200
# Command-line config beats every file git reads, so none of these can be
# turned back on by the checkout. The jail contains whatever is missed here.
GIT_OVERRIDES = {
    "core.fsmonitor": "false",
    "core.hooksPath": "/dev/null",
    "core.pager": "cat",
    "log.showSignature": "false",
    "gc.auto": "0",
    "maintenance.auto": "false",
    "protocol.allow": "never",
}


class Refused(Exception):
    pass


def harden_git() -> None:
    """Every git this process runs (artl_gate.git passes os.environ on)."""
    os.environ["GIT_CONFIG_COUNT"] = str(len(GIT_OVERRIDES))
    for i, (key, value) in enumerate(GIT_OVERRIDES.items()):
        os.environ[f"GIT_CONFIG_KEY_{i}"] = key
        os.environ[f"GIT_CONFIG_VALUE_{i}"] = value
    os.environ["GIT_TERMINAL_PROMPT"] = "0"
    os.environ["GIT_NO_LAZY_FETCH"] = "1"


def commit(top: str, rev: str) -> str:
    sha = g.git(top, "rev-parse", "--verify", "-q", rev + "^{commit}")
    if not sha:
        raise Refused(f"{rev!r} is not a commit in {top}")
    return sha


def default_from(top: str, end: str) -> str:
    base = g.local_base_ref(top)
    mb = g.git(top, "merge-base", base, end) if base else None
    if not mb:
        raise Refused(f"cannot tell where {end[:12]} leaves the default branch in {top}; "
                      f"name the range's start with `from`")
    return mb


def change_section(top: str, branch: str | None, start: str, end: str) -> tuple[str, str]:
    """(text that follows the capsule, "full" | "summary") for start..end."""
    counted = g.git(top, "rev-list", "--count", f"{start}..{end}")
    if not (counted or "").isdigit():
        raise Refused(f"git rev-list {start[:12]}..{end[:12]} failed in {top}")
    count = int(counted)
    if count == 0:
        return (f"\n\n--- artl review: no commits since {start[:12]}, so nothing new "
                f"in this round ---\n", "full")
    log = g.git(top, "log", "--no-decorate", "--format=%h %s", f"{start}..{end}") or ""
    head = (f"\n\n--- artl review: the change under review ---\n"
            f"Checkout {top}, branch {branch}: {count} commit(s), {start[:12]}..{end[:12]}:\n"
            + "\n".join(log.splitlines()[:MAX_LOG_LINES]) + "\n\n")
    # The change itself: a repository's textconv or external diff driver may
    # render a file as anything, and this diff is what the review is shown.
    diff = g.git(top, "diff", "--no-textconv", "--no-ext-diff", "--submodule=log",
                 "--ignore-submodules=none", start, end, timeout=g.SNAPSHOT_TIMEOUT_S)
    if diff is None:
        raise Refused(f"git diff {start[:12]}..{end[:12]} failed in {top}")
    absent = [line.split()[1] for line in diff.splitlines()
              if line.startswith("Submodule ") and line.endswith("(commits not present)")]
    if absent:
        raise Refused(f"this checkout lacks the commits of submodule(s) {', '.join(absent)}, "
                      f"so the review would see a pin move as two bare ids; run `git "
                      f"submodule update --init` and review again")
    if len(diff) <= MAX_DIFF_CHARS:
        return (head + "Its diff (git diff --submodule=log: a submodule pin move shows as "
                "the commits it brings in or drops):\n\n" + diff + "\n", "full")
    if count == 1:
        raise Refused(f"commit {end[:12]} alone has a {len(diff)}-character diff, more than "
                      f"the {MAX_DIFF_CHARS} one review prompt takes; split it into smaller "
                      f"commits and review each")
    # --stat runs a textconv driver too (measured, git 2.56), so it is off here.
    stat = g.git(top, "diff", "--no-textconv", "--no-ext-diff", "--stat=200", "--summary",
                 "--ignore-submodules=none", start, end, timeout=g.SNAPSHOT_TIMEOUT_S) or ""
    return (head + f"Its diff is {len(diff)} characters, too big for this prompt, so this "
            "is its file-level summary. Each commit is reviewed on its own; this pass is "
            "for how the commits interact. Read the files you need.\n\n" + stat + "\n",
            "summary")


def verify(pairs: list[list[str]]) -> None:
    for path, ident in pairs:
        try:
            st = os.stat(path)
        except OSError:
            raise Refused(f"{path} changed after the broker checked it; not run") from None
        if f"{st.st_dev}:{st.st_ino}" != ident:
            raise Refused(f"{path} changed after the broker checked it; not run")


def prepare(checkout: str, start: str | None, end: str | None, since: str | None,
            resume: bool) -> dict:
    # Resolved by git itself, with no walk up to an existing parent: a missing
    # path fails, so a removed worktree never yields its container.
    top = g.git(checkout, "rev-parse", "--show-toplevel")
    common = g.git(checkout, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if not top or not common:
        raise Refused(f"{checkout} is not inside a git checkout")
    to = commit(top, end or "HEAD")
    frm = commit(top, start or since or default_from(top, to))
    if not g.is_ancestor(top, frm, to):
        raise Refused(f"from {frm[:12]} is not an ancestor of to {to[:12]}")
    if not resume and frm == to:
        raise Refused(f"{frm[:12]}..{to[:12]} holds no commits; commit the work first")
    branch = g.current_branch(top)
    section, shown = change_section(top, branch, frm, to)
    return {"top": top, "repo": os.path.realpath(common), "branch": branch,
            "from": frm, "to": to, "diff": shown, "section": section,
            "quotable": sorted(g.quotable_lines(top, frm, to)),
            "claude_md": (Path(top) / "CLAUDE.md").is_file()}


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(prog="prepare.py")
    ap.add_argument("checkout")
    ap.add_argument("--verify", nargs=2, action="append", default=[],
                    metavar=("DIR", "DEV:INO"))
    ap.add_argument("--from", dest="start")
    ap.add_argument("--to", dest="end")
    ap.add_argument("--since")
    ap.add_argument("--resume", action="store_true")
    args = ap.parse_args(argv)
    harden_git()
    try:
        verify(args.verify)
        out = prepare(args.checkout, args.start, args.end, args.since, args.resume)
    except Refused as e:
        print(f"prepare: {e}", file=sys.stderr)
        return 2
    sys.stdout.write(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
