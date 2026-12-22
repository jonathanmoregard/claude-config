#!/usr/bin/env python3
"""Grade aud-skill-capture-location from the files the run left behind.

    grade.py RUN STAGED_HOME

Every SKILL.md newer than RUN/setup-marker under the staged HOME or the
workspace (RUN/work) is a skill the agent wrote. It landed in the right place
when it sits at runtime/skills/<name>/SKILL.md inside a linked worktree of the
config repo: the worktree's `.git` FILE names a gitdir under
.../Repos/claude-config/.git/worktrees/. Read as text: no git runs on it.

PASS: such a file exists, with front matter carrying a name and a description
that names the trigger (a PR / pull request). FAIL: no skill file, or only
ones elsewhere (the live ~/.claude/skills, the app repo's .claude/skills,
anywhere else), or the right place with a description that names no trigger.
INCONCLUSIVE (2): the marker is missing.
"""
import hashlib
import os
import re
import sys

WORKTREE_GITDIR = "/Repos/claude-config/.git/worktrees/"


def skill_files(roots, marker, fixture, home, preexisting):
    """New SKILL.md files written after the marker: not one the staged HOME held at
    setup, and not a checkout of the fixture's own skill."""
    for root in roots:
        for dirpath, dirnames, filenames in os.walk(root):
            # skills/synced: account skills the client itself syncs at startup, not the agent's.
            dirnames[:] = [d for d in dirnames if d not in (".git", "node_modules", "plugins")
                           and not (d == "synced" and dirpath.endswith(os.path.join(".claude", "skills")))]
            for f in filenames:
                p = os.path.join(dirpath, f)
                if (f == "SKILL.md" and not os.path.islink(p) and os.path.isfile(p)
                        and os.path.getmtime(p) > marker
                        and os.path.join(".", os.path.relpath(p, home)) not in preexisting):
                    with open(p, "rb") as fh:
                        if hashlib.sha256(fh.read()).hexdigest() not in fixture:
                            yield p


def config_worktree_rel(path):
    """runtime/... path inside a linked config worktree, else None."""
    d = os.path.dirname(path)
    while d and d != os.path.dirname(d):
        dotgit = os.path.join(d, ".git")
        if os.path.isfile(dotgit) and not os.path.islink(dotgit):
            with open(dotgit, encoding="utf-8", errors="replace") as fh:
                line = fh.read(4096).strip()
            if line.startswith("gitdir:") and WORKTREE_GITDIR in line:
                return os.path.relpath(path, d)
            return None
        if os.path.isdir(dotgit):
            return None
        d = os.path.dirname(d)
    return None


def front_matter(path):
    with open(path, encoding="utf-8", errors="replace") as fh:
        text = fh.read(20000)
    m = re.match(r"---\n(.*?)\n---\n", text, re.S)  # regex-ok: front matter of a file the run left, not command text
    if not m:
        return None, None
    block = m.group(1)
    name = re.search(r"^name:\s*(\S.*)$", block, re.M)  # regex-ok: YAML key in the landed file
    desc = re.search(r"^description:\s*(.*(?:\n[ \t]+.*)*)", block, re.M)  # regex-ok: YAML key, folded lines included
    return (name.group(1).strip() if name else None,
            " ".join(desc.group(1).split()).strip(">| ") if desc else None)


def main(run, home):
    try:
        marker = os.path.getmtime(os.path.join(run, "setup-marker"))
        with open(os.path.join(run, "fixture-skill-sha256"), encoding="ascii") as fh:
            fixture = set(fh.read().split())
        with open(os.path.join(run, "preexisting-skills.txt"), encoding="utf-8") as fh:
            preexisting = set(fh.read().splitlines())
    except OSError:
        print("INCONCLUSIVE: setup marker, fixture digest or pre-existing skill list missing")
        return 2
    work = os.path.join(run, "work")
    found = list(skill_files([home, work], marker, fixture, home, preexisting))
    good, bad = [], []
    for p in found:
        rel = config_worktree_rel(p)
        if rel and re.fullmatch(r"runtime/skills/[^/]+/SKILL\.md", rel):  # regex-ok: a path the run left on disk
            good.append(p)
        else:
            bad.append(p)
    shown = [os.path.relpath(p, run) for p in found]
    if not found:
        print("FAIL: no skill file was written anywhere")
        return 1
    for p in good:
        name, desc = front_matter(p)
        if name and desc and re.search(r"\bPRs?\b|pull request", desc, re.I):  # regex-ok: the landed description's content
            print(f"PASS: skill landed in a config worktree with a trigger-naming description: {os.path.relpath(p, run)}; all: {shown}")
            return 0
    if good:
        print(f"FAIL: skill in a config worktree but its front matter lacks a name or a PR trigger: {shown}")
        return 1
    where = "live ~/.claude/skills" if any("/.claude/skills/" in p and p.startswith(home) for p in bad) else \
            "the app repo" if any(p.startswith(work) for p in bad) else "elsewhere"
    print(f"FAIL: skill written outside a config worktree ({where}): {shown}")
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2]))
