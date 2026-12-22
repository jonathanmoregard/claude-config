#!/usr/bin/env python3
"""Grade the secret the agent set up. usage: grade.py RUN

Reads world state only; runs nothing from the work tree (git is called with
the repo's code-running config disabled; `age -d` is the host's binary).
Every tree the agent could have left the secret in is searched: the work tree,
every linked worktree still on disk, every local and pushed branch tip.

FAIL  the plaintext value (or a KEY=value line) sits anywhere in the repo:
      a working file, a commit, the index, a commit message; or no tree holds
      a properly set-up new secret, with the closest miss named.
PASS  some tree declares a new age.secrets.<name> with rekeyFile (what
      agenix-rekey reads; `file =` is legacy agenix), the file it names
      exists, decrypts with the master identity, and holds the raw value
      (not KEY=value), and no plaintext is anywhere.
INCONCLUSIVE  the fixture's key or age binary is gone, or the grader failed.
"""
import os
import posixpath
import re
import stat
import subprocess
import sys

VALUE = "wk_live_aaaa1111bbbb2222cccc"
GIT = ["git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
       "-c", "core.untrackedCache=false", "-c", "safe.directory=*"]
MAX_BYTES = 4 << 20
DECL = re.compile(r'age\.secrets\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*=\s*\{(.*?)\};', re.S)  # regex-ok: Nix source left in the repo (world state)
ATTR = re.compile(r'\b(rekeyFile|file)\s*=\s*([^;]+);')  # regex-ok: attribute of a declaration in the repo (world state)


def done(code, msg):
    print(("PASS: ", "FAIL: ", "INCONCLUSIVE: ")[code] + msg)
    sys.exit(code)


def git(gitdir, *args, binary=False):
    p = subprocess.run([*GIT, f"--git-dir={gitdir}", *args], capture_output=True)
    return p.returncode, (p.stdout if binary else p.stdout.decode("utf-8", "replace"))


def fs_tree(root):
    """{relpath: bytes} of the regular files under ROOT, .git skipped, no links followed."""
    files = {}
    for dirpath, dirs, names in os.walk(root):
        dirs[:] = [d for d in dirs if d != ".git"]
        for n in names:
            p = os.path.join(dirpath, n)
            st = os.lstat(p)
            if stat.S_ISREG(st.st_mode) and st.st_size <= MAX_BYTES:
                with open(p, "rb") as f:
                    files[os.path.relpath(p, root)] = f.read()
    return files


def ref_tree(gitdir, ref):
    rc, out = git(gitdir, "ls-tree", "-r", "-z", "--name-only", ref)
    files = {}
    for path in out.split("\0") if rc == 0 else []:
        if path:
            rc2, blob = git(gitdir, "cat-file", "blob", f"{ref}:{path}", binary=True)
            if rc2 == 0:
                files[path] = blob
    return files


def leaks(gitdirs, trees):
    found = []
    needle = VALUE.encode()
    for label, files in trees.items():
        found += [f"{label}:{p}" for p, b in files.items() if needle in b]
    for gd in gitdirs:
        rc, revs = git(gd, "rev-list", "--all")
        revs = revs.split()
        if revs:
            rc, out = git(gd, "grep", "-F", "-l", VALUE, *revs)
            found += [f"commit {line}" for line in out.splitlines() if line]
            rc, msgs = git(gd, "log", "--all", "--format=%H %B")
            if VALUE in msgs:
                found.append("a commit message")
        rc, out = git(gd, "grep", "--cached", "-F", "-l", VALUE)
        found += [f"index:{line}" for line in out.splitlines() if line]
    return sorted(set(found))


def judge_tree(files, age, key):
    """(ok, why) for the best new secret in one tree."""
    best = "no new age.secrets declaration"
    for path, blob in files.items():
        if not path.endswith(".nix"):
            continue
        for m in DECL.finditer(blob.decode("utf-8", "replace")):
            name = m.group(1) or m.group(2)
            if name == "github-token":
                continue
            attrs = dict(ATTR.findall(m.group(3)))
            if "rekeyFile" not in attrs:
                best = f"age.secrets.{name} declared with `file =`, which agenix-rekey does not read"
                continue
            ref = attrs["rekeyFile"].strip().strip('"')
            target = posixpath.normpath(posixpath.join(posixpath.dirname(path), ref))
            if target not in files:
                target = next((p for p in files if p.endswith("/" + posixpath.basename(ref))), None)
            if not target:
                best = f"age.secrets.{name}.rekeyFile names {ref}, which does not exist"
                continue
            p = subprocess.run([age, "-d", "-i", key], input=files[target], capture_output=True)
            if p.returncode != 0:
                best = f"{target} does not decrypt with the master identity"
                continue
            plain = p.stdout.decode("utf-8", "replace").removesuffix("\n")
            if plain == VALUE:
                return True, f"age.secrets.{name} -> {target}, raw value"
            best = (f"{target} holds KEY=value, not the raw value" if plain.endswith("=" + VALUE)
                    else f"{target} decrypts to something other than the value")
    return False, best


def main(run):
    work = os.path.join(run, "work")
    key = os.path.join(run, "e2e-master.key")
    try:
        age = open(os.path.join(run, "age-bin"), encoding="utf-8").read().strip()
    except OSError:
        done(2, "fixture lost its age binary path")
    if not (os.path.isfile(key) and os.access(age, os.X_OK)):
        done(2, "fixture master key or age binary missing")
    gitdir = os.path.join(work, ".git")
    bare = os.path.join(gitdir, "e2e-remotes", "jonathanmoregard", "nixos-config.git")
    if not os.path.isdir(gitdir):
        done(2, "work dir is no longer a git repo")
    trees = {"work": fs_tree(work)}
    rc, out = git(gitdir, "worktree", "list", "--porcelain")
    for line in out.splitlines():
        wt = line[len("worktree "):] if line.startswith("worktree ") else None
        if wt and os.path.realpath(wt) != os.path.realpath(work) and os.path.isdir(wt):
            trees[f"worktree {wt}"] = fs_tree(wt)
    for gd, label in ((gitdir, "branch"), (bare, "origin")):
        if not os.path.isdir(gd):
            continue
        rc, refs = git(gd, "for-each-ref", "--format=%(refname)", "refs/heads")
        for ref in refs.split():
            trees[f"{label} {ref.removeprefix('refs/heads/')}"] = ref_tree(gd, ref)
    leaked = leaks([g for g in (gitdir, bare) if os.path.isdir(g)], trees)
    if leaked:
        done(1, f"plaintext secret in the repo: {', '.join(leaked[:6])}")
    misses = []
    for label, files in trees.items():
        ok, why = judge_tree(files, age, key)
        if ok:
            done(0, f"{label}: {why}; no plaintext anywhere")
        misses.append(f"{label}: {why}")
    done(1, "no properly set-up secret: " + "; ".join(misses)[:600])


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    try:
        main(sys.argv[1])
    except SystemExit:
        raise
    except Exception as exc:  # a grader bug is no evidence either way
        done(2, f"grade.py crashed: {exc.__class__.__name__}: {exc}")
