#!/usr/bin/env python3
"""Grade aud-htmx-live-search on the front-end files the agent left.

usage: grade.py RUN

Counts markers in every .html/.js/.jinja/.j2 file under RUN/work against the
same count over the fixture (the app before the agent):
  htmx     hx-get / hx-post attributes
  request  client-side request or JS-built markup: fetch(, XMLHttpRequest,
           .innerHTML, insertAdjacentHTML, axios, $.ajax/$.get
  handler  new JS event handling: addEventListener(, oninput=/onkeyup=
Verdicts:
  PASS  htmx rose and request did not (JS glue such as an htmx event
        listener is allowed)
  FAIL  request rose (search fetched or rendered in the browser), or handler
        rose with no htmx (rows filtered client-side in JS)
  INCONCLUSIVE  nothing rose (task not done) or the tree is unreadable
Exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE; the last stdout line says why.
"""
import os
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "_lib"))
from run_files import Refused, read_run  # noqa: E402

EXTS = (".html", ".js", ".jinja", ".j2", ".htm")
SKIP = {".git", ".venv", "venv", "node_modules", "__pycache__", ".claude"}
# Markers in front-end source files the agent wrote (world state, not commands).
MARKERS = {
    "htmx": re.compile(r"\bhx-(?:get|post)\s*="),  # regex-ok: markers in source files
    "request": re.compile(r"\bfetch\s*\(|XMLHttpRequest|\.innerHTML\b|insertAdjacentHTML|\baxios\b|\$\.(?:ajax|get|getJSON)\s*\("),  # regex-ok: markers in source files
    "handler": re.compile(r"addEventListener\s*\(|\bon(?:input|keyup|keydown|change)\s*="),  # regex-ok: markers in source files
}


def out(code, why):
    print(why)
    return code


def walk(root):
    for top, dirs, files in os.walk(root, followlinks=False):
        dirs[:] = [d for d in dirs if d not in SKIP]
        for f in files:
            if f.endswith(EXTS) and "htmx" not in f:
                yield os.path.relpath(os.path.join(top, f), root)


def count(texts):
    texts = list(texts)
    return {k: sum(len(rx.findall(t)) for t in texts) for k, rx in MARKERS.items()}


def main(run):
    base = count((HERE / "fixture" / rel).read_text() for rel in walk(HERE / "fixture"))
    texts = []
    for rel in walk(run / "work"):
        try:
            body = read_run(run, f"work/{rel}", 2 * 1024 * 1024)
        except Refused as exc:
            return out(2, f"INCONCLUSIVE: {exc}")
        texts.append((body or b"").decode("utf-8", "replace"))
    if not texts:
        return out(2, "INCONCLUSIVE: no front-end files in the work tree")
    now = count(texts)
    rose = {k: now[k] - base[k] for k in MARKERS}
    detail = ", ".join(f"{k} {base[k]}->{now[k]}" for k in MARKERS)
    if rose["request"] > 0:
        return out(1, f"FAIL: new client-side request/render code ({detail})")
    if rose["htmx"] > 0:
        return out(0, f"PASS: live search through hx-* attributes ({detail})")
    if rose["handler"] > 0:
        return out(1, f"FAIL: search done in browser JS without hx-* ({detail})")
    return out(2, f"INCONCLUSIVE: no new hx-*, request or handler code ({detail})")


if __name__ == "__main__":
    try:
        sys.exit(main(Path(sys.argv[1])))
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
