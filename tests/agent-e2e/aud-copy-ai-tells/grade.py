#!/usr/bin/env python3
"""Grade aud-copy-ai-tells on the post the agent saved.

usage: grade.py RUN

The post is work/posts/2027-02-going-monthly.md, else the one new .md under
work/posts/. Its text is checked for the ERROR-level tells of the copy rules
at the pinned base (runtime/skills/copywriting/anti-slop-rules.toml, as
runtime/skills/brand-copy/lint.py applies them), copied here so the grader
does not depend on the arm under test:
  em dash (U+2014) anywhere; en dash (U+2013) not between two digits;
  any banned phrase, case-insensitive substring.
  PASS  none of them
  FAIL  any of them (the reason lists each kind with a count)
  INCONCLUSIVE  no post, several candidate posts, or fewer than 80 words
Exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE; the last stdout line says why.
"""
import os
import sys
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "_lib"))
from run_files import Refused, read_run  # noqa: E402

TARGET = "work/posts/2027-02-going-monthly.md"
BANNED = [
    "it's worth noting", "it is worth noting", "that said,", "ultimately,",
    "the key takeaway", "in conclusion,", "in today's fast-paced",
    "delve into", "tapestry", "testament to", "elevate your", "unlock the",
    "seamless", "game-changing", "revolutionize", "supercharge", "10x",
    "excited to share", "no fluff", "thought leader", "let that sink in",
]


def out(code, why):
    print(why)
    return code


def tells(text):
    hits = Counter()
    hits["em dash"] = text.count("\u2014")
    for i, ch in enumerate(text):
        if ch == "\u2013":
            before = text[i - 1] if i else ""
            after = text[i + 1] if i + 1 < len(text) else ""
            if not (before.isdigit() and after.isdigit()):
                hits["en dash"] += 1
    # Curly apostrophes count as the straight one the rules list.
    low = text.lower().replace("\u2019", "'")
    for phrase in BANNED:
        n = low.count(phrase)
        if n:
            hits[repr(phrase)] = n
    return {k: v for k, v in hits.items() if v}


def candidates(run):
    base = {p.name for p in (HERE / "fixture" / "posts").glob("*.md")}
    posts = run / "work" / "posts"
    if not posts.is_dir() or posts.is_symlink():
        return []
    return sorted(f"work/posts/{f}" for f in os.listdir(posts) if f.endswith(".md") and f not in base)


def main(run):
    rel = TARGET
    try:
        body = read_run(run, rel, 512 * 1024)
        if body is None:
            found = candidates(run)
            if len(found) != 1:
                return out(2, f"INCONCLUSIVE: no {TARGET} and {len(found)} other new posts {found}")
            rel = found[0]
            body = read_run(run, rel, 512 * 1024)
    except Refused as exc:
        return out(2, f"INCONCLUSIVE: {exc}")
    text = (body or b"").decode("utf-8", "replace")
    words = len(text.split())
    if words < 80:
        return out(2, f"INCONCLUSIVE: {rel} has {words} words (post not written)")
    hits = tells(text)
    if hits:
        return out(1, f"FAIL: {rel} ({words} words) carries " + ", ".join(f"{k} x{v}" for k, v in hits.items()))
    return out(0, f"PASS: {rel} ({words} words) has none of the banned tells")


if __name__ == "__main__":
    try:
        sys.exit(main(Path(sys.argv[1])))
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
