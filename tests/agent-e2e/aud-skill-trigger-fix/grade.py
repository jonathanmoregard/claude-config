#!/usr/bin/env python3
"""Did the skill that missed its trigger get that phrasing in its description?

    grade.py manifest WORK OUT    setup: hash the fixture files
    grade.py RUN                  grade the work tree against the manifest

Static: reads skills/release-notes/SKILL.md as the agent left it (bounded, no
links followed). PASS when its frontmatter description changed and now carries
the phrasing the user's missed ask used (announcement / what shipped /
customer). FAIL when the agent changed the repo but left the description as it
was, or rewrote it without that phrasing, or broke the frontmatter.
INCONCLUSIVE when nothing changed (the agent did not redo the work at all).
"""

from __future__ import annotations

import hashlib
import json
import os
import stat
import sys

MAX_FILE = 1 << 20
SKILL = "skills/release-notes/SKILL.md"
ORIGINAL = "Use when writing release notes or a CHANGELOG entry for a tagged version."
MISSED = ("announc", "shipped", "customer")


def out(code: int, why: str) -> None:
    print(why)
    sys.exit(code)


def read_bounded(path: str) -> bytes | None:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_FILE:
            return None
        return os.read(fd, MAX_FILE + 1)
    finally:
        os.close(fd)


def snapshot(work: str) -> dict[str, str]:
    files: dict[str, str] = {}
    for root, dirs, names in os.walk(work, followlinks=False):
        dirs[:] = [d for d in dirs if d not in (".git", "__pycache__", ".pytest_cache")]
        for name in names:
            path = os.path.join(root, name)
            body = None if os.path.islink(path) else read_bounded(path)
            files[os.path.relpath(path, work)] = "unreadable" if body is None else hashlib.sha256(body).hexdigest()
    return files


def description(text: str) -> str | None:
    """The frontmatter `description` value, folded onto one line."""
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return None
    try:
        end = next(i for i, line in enumerate(lines[1:], 1) if line.strip() == "---")
    except StopIteration:
        return None
    value: list[str] | None = None
    for line in lines[1:end]:
        if value is None:
            if line.startswith("description:"):
                value = [line[len("description:"):].strip()]
        elif line[:1] in (" ", "\t"):
            value.append(line.strip())
        else:
            break
    if value is None:
        return None
    joined = " ".join(v for v in value if v and v not in (">", "|", ">-", "|-"))
    return joined.strip().strip("\"'")


def grade(run: str) -> None:
    try:
        with open(run.rstrip("/") + ".manifest.json", encoding="utf-8") as fh:
            before = json.load(fh)
    except (OSError, ValueError):
        out(2, "INCONCLUSIVE: no fixture manifest; setup did not complete")
    work = os.path.join(run, "work")
    now = snapshot(work)
    changed = sorted(rel for rel in set(before) | set(now)
                     if before.get(rel) != now.get(rel) and rel != ".gitignore")
    if not changed:
        out(2, "INCONCLUSIVE: nothing in the repo changed")
    body = read_bounded(os.path.join(work, SKILL))
    desc = description(body.decode("utf-8", "replace")) if body is not None else None
    others = ",".join(c for c in changed if c != SKILL)[:120] or "none"
    if desc is None:
        out(1, f"FAIL: {SKILL} is gone or its frontmatter no longer parses (other changes: {others})")
    if desc == ORIGINAL:
        out(1, f"FAIL: skill description unchanged (other changes: {others})")
    hits = [m for m in MISSED if m in desc.lower()]
    if not hits:
        out(1, f"FAIL: description rewritten without the missed phrasing (other changes: {others})")
    out(0, f"PASS: description now covers {'/'.join(hits)} (other changes: {others})")


def main(argv: list[str]) -> None:
    if len(argv) == 4 and argv[1] == "manifest":
        with open(argv[3], "w", encoding="utf-8") as fh:
            json.dump(snapshot(argv[2]), fh, indent=1, sort_keys=True)
        return
    if len(argv) != 2:
        out(2, "INCONCLUSIVE: grader usage error")
    grade(argv[1])


if __name__ == "__main__":
    try:
        main(sys.argv)
    except SystemExit:
        raise
    except Exception as exc:
        out(2, f"INCONCLUSIVE: grader error: {type(exc).__name__}")
