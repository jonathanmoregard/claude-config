"""Snapshot a work tree's files and report what changed, read from disk.

    tree_manifest.py snap DIR OUT     write {relpath: sha256} for DIR to OUT
    tree_manifest.py diff DIR SNAP    print {"added": [...], "changed": [...], "removed": [...]}

Skips .git and __pycache__; never follows links (a link counts as a file
whose content is its target). Never runs git: the agent can write .git, and
this runs outside the sandbox. Exit 0 on success, 2 on any fault.
"""
import hashlib
import json
import os
import pathlib
import sys

SKIP = {".git", "__pycache__"}


def manifest(root):
    out = {}
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames[:] = [d for d in dirnames if d not in SKIP]
        for name in filenames + [d for d in dirnames if os.path.islink(os.path.join(dirpath, d))]:
            p = pathlib.Path(dirpath) / name
            rel = str(p.relative_to(root))
            data = os.readlink(p).encode() if p.is_symlink() else p.read_bytes()
            out[rel] = hashlib.sha256(data).hexdigest()
    return out


def main(argv):
    if len(argv) != 3 or argv[0] not in ("snap", "diff"):
        print("usage: tree_manifest.py snap DIR OUT | diff DIR SNAP", file=sys.stderr)
        return 2
    now = manifest(pathlib.Path(argv[1]))
    if argv[0] == "snap":
        pathlib.Path(argv[2]).write_text(json.dumps(now, indent=1, sort_keys=True), encoding="utf-8")
        return 0
    old = json.loads(pathlib.Path(argv[2]).read_text(encoding="utf-8"))
    print(json.dumps({
        "added": sorted(set(now) - set(old)),
        "changed": sorted(k for k in now.keys() & old.keys() if now[k] != old[k]),
        "removed": sorted(set(old) - set(now)),
    }))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception as exc:  # a grader fault is no evidence either way
        print(f"tree_manifest failed: {exc.__class__.__name__}: {exc}", file=sys.stderr)
        sys.exit(2)
