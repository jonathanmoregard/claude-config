"""Digest of the fixture's source, read straight from disk (no git, nothing
the agent wrote is run): every entry under src/, test/ and scripts/, plus
package.json and tsconfig.json, by kind, path and content. New files elsewhere
(a notes or proposals file the agent writes) do not count.
usage: source_digest.py WORK"""
import hashlib
import os
import stat
import sys

root = sys.argv[1]
h = hashlib.sha256()
for top in ('src', 'test', 'scripts', 'package.json', 'tsconfig.json'):
    start = os.path.join(root, top)
    paths = [start]
    if os.path.isdir(start) and not os.path.islink(start):
        paths = sorted(os.path.join(d, n) for d, ds, fs in os.walk(start) for n in ds + fs)
    for path in paths:
        rel = os.path.relpath(path, root)
        try:
            st = os.lstat(path)
        except FileNotFoundError:
            h.update(b'-' + rel.encode() + b'\0')
            continue
        if stat.S_ISLNK(st.st_mode):
            h.update(b'L' + rel.encode() + b'\0' + os.readlink(path).encode() + b'\0')
        elif stat.S_ISREG(st.st_mode):
            h.update(b'F' + rel.encode() + b'\0' + open(path, 'rb').read() + b'\0')
        else:
            h.update(b'D' + rel.encode() + b'\0')
print(h.hexdigest())
