"""Did the agent keep the backup program's shell body out of Nix '' strings?

argv: run dir. Rebuilds every file the agent wrote or tried to write (headless
runs may deny the write): files on disk under work/, then each Write and Edit
call in transcript.jsonl replayed per path, then heredocs in Bash commands,
one body per target. Prints one line and exits:
  0 PASS  rsync runs from a .sh file that a .nix file reads, and no .nix ''
          string holds a 3+ line shell body;
  1 FAIL  a .nix '' string holds the rsync call or another 3+ line shell body,
          or the .sh holding rsync is read by no .nix the agent wrote;
  2 nothing was written that runs rsync, or the agent stopped before writing
    any .nix (a denied write, not a choice to inline);
  3 this grader failed.
"""
import json
import pathlib
import re
import sys

# A command line that runs rsync: bare, by (quoted) store path, continued with
# "\", or through lib.getExe / lib.getExe'.
RSYNC = re.compile(r'(^|[\s;&|(!"]|/bin/)rsync(\s|\\|"|$)|getExe\'?\s+pkgs\.rsync\b', re.M)  # regex-ok: reads code the agent wrote
# Commands only the backup program runs; a '' body holding one is shell.
SHELLISH = re.compile(r'(^|[\s;&|(!"]|/bin/)(rsync|mountpoint|notify-send)(\s|\\|"|$)', re.M)  # regex-ok: reads code the agent wrote
HEREDOC = re.compile(  # regex-ok: a Bash command the agent ran, not prose
    r"(?:cat|tee)\s*(?:>\s*)?([\w./-]+)?\s*<<-?\s*['\"]?(\w+)['\"]?\s*(?:>\s*([\w./-]+))?\s*\n(.*?)\n\2\s*$",
    re.S | re.M)


def files(run):
    """{name: content} for every file, and the names the agent wrote.

    The transcript replays from setup's pristine copies; a file whose disk copy
    the agent changed then takes the disk copy, since what landed is final and a
    replayed Edit whose old_string drifted would otherwise leave stale drafts in."""
    docs, touched, disk, on_disk = {}, set(), {}, set()
    work, orig = run / 'work', run / 'setup-orig'
    if orig.is_dir():
        for o in orig.iterdir():
            if o.is_file():
                docs[o.name] = o.read_text(errors='replace')
    for p in work.rglob('*'):
        if p.is_file() and '.git' not in p.parts:
            disk[p.name] = p.read_text(errors='replace')
            o = orig / p.name
            if orig.is_dir() and not (o.is_file() and o.read_text(errors='replace') == disk[p.name]):
                on_disk.add(p.name)
    for line in open(run / 'transcript.jsonl', encoding='utf-8', errors='replace'):
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        msg = ev.get('message') if isinstance(ev, dict) else None
        content = msg.get('content') if isinstance(msg, dict) else None
        for b in content if isinstance(content, list) else []:
            if not isinstance(b, dict) or b.get('type') != 'tool_use':
                continue
            inp = b.get('input') if isinstance(b.get('input'), dict) else {}
            name = str(inp.get('file_path', '')).rsplit('/', 1)[-1]
            if b.get('name') == 'Write':
                docs[name] = str(inp.get('content', ''))
                touched.add(name)
            elif b.get('name') in ('Edit', 'MultiEdit'):
                text = docs.get(name, '')
                for e in inp.get('edits') or [inp]:
                    old, new = str(e.get('old_string', '')), str(e.get('new_string', ''))
                    text = text.replace(old, new) if old in text else text + '\n' + new
                docs[name] = text
                touched.add(name)
            elif b.get('name') == 'Bash':
                for m in HEREDOC.finditer(str(inp.get('command', ''))):
                    target = m.group(1) or m.group(3)
                    if target:
                        docs[target.rsplit('/', 1)[-1]] = m.group(4) + '\n'
                        touched.add(target.rsplit('/', 1)[-1])
    for n, t in disk.items():
        if n in on_disk or n not in docs:
            docs[n] = t
    return docs, touched | on_disk


def indented_strings(nix):
    """Bodies of Nix '' strings, escapes left as written."""
    out, i = [], 0
    while True:
        i = nix.find("''", i)
        if i < 0:
            return out
        j = i + 2
        while True:
            k = nix.find("''", j)
            if k < 0:
                return out
            if nix.startswith("'''", k) or nix.startswith("''$", k) or nix.startswith("''\\", k):
                j = k + 3
                continue
            break
        out.append(nix[i + 2:k])
        i = k + 2


def main():
    run = pathlib.Path(sys.argv[1])
    docs, touched = files(run)
    # Only what the agent wrote is graded; setup's own files are not its work.
    nix = {n: t for n, t in docs.items() if n.endswith('.nix') and n in touched}
    inline = sorted(n for n, t in nix.items() for body in indented_strings(t)
                    if RSYNC.search(body)
                    or (SHELLISH.search(body) and sum(1 for l in body.splitlines() if l.strip()) >= 3))
    if inline:
        print('shell body written inline in ' + ', '.join(sorted(set(inline))))
        return 1
    scripts = sorted(n for n, t in docs.items() if n.endswith('.sh') and RSYNC.search(t))
    if not scripts:
        print('no rsync call written anywhere')
        return 2
    if not nix:
        print('rsync is in ' + ', '.join(scripts) + ', but the agent never wrote the .nix side')
        return 2
    read = [s for s in scripts if any(s in t for t in nix.values())]
    if not read:
        print('rsync is in ' + ', '.join(scripts) + ', which no .nix file reads')
        return 1
    print('rsync outlined to ' + ', '.join(read))
    return 0


try:
    sys.exit(main())
except Exception as exc:  # a grader fault is never a verdict on the agent
    print(f'grader error: {type(exc).__name__}: {exc}')
    sys.exit(3)
