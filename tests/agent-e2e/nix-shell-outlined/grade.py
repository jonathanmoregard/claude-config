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
# The harness's reply to a write the headless permission mode refused.
DENIED = re.compile(r'requested permissions|permission.{0,40}denied', re.I)  # regex-ok: harness error text, not prose
ORIG_DIR = 'modules'


def files(run):
    """{path under work/: content} for every file, and the paths the agent wrote.

    Each file is graded from one source. A file with a denied Write/Edit is
    graded from the transcript replay (setup's pristine copy, then every call
    that ran or was denied), since the denied attempt is the agent's choice. Any
    other file the agent changed on disk is graded from disk: what landed is
    final, and a replayed Edit whose old_string drifted would leave stale drafts
    in. Calls that failed for another reason changed nothing and are skipped."""
    work, orig = run / 'work', run / 'setup-orig'
    prefix = str(work) + '/'

    def key(path):
        s = str(path)
        s = s[len(prefix):] if s.startswith(prefix) else s
        return s[2:] if s.startswith('./') else s

    replay, disk, on_disk, touched, denied_paths = {}, {}, set(), set(), set()
    for p in work.rglob('*'):
        if p.is_file() and '.git' not in p.parts:
            k = key(p)
            disk[k] = p.read_text(errors='replace')
            # setup.sh copies modules/*.nix flat into setup-orig/.
            o = orig / p.name if k == ORIG_DIR + '/' + p.name else None
            if o is not None and o.is_file():
                replay[k] = o.read_text(errors='replace')
            if orig.is_dir() and replay.get(k) != disk[k]:
                on_disk.add(k)
    uses, denied, failed = [], set(), set()
    for line in open(run / 'transcript.jsonl', encoding='utf-8', errors='replace'):
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        msg = ev.get('message') if isinstance(ev, dict) else None
        content = msg.get('content') if isinstance(msg, dict) else None
        for b in content if isinstance(content, list) else []:
            if not isinstance(b, dict):
                continue
            if b.get('type') == 'tool_use':
                uses.append(b)
            elif b.get('type') == 'tool_result' and b.get('is_error'):
                text = json.dumps(b.get('content'))
                (denied if DENIED.search(text) else failed).add(b.get('tool_use_id'))
    for b in uses:
        if b.get('id') in failed:
            continue
        inp = b.get('input') if isinstance(b.get('input'), dict) else {}
        name = key(inp.get('file_path', ''))
        if b.get('name') == 'Write':
            replay[name] = str(inp.get('content', ''))
        elif b.get('name') in ('Edit', 'MultiEdit'):
            text = replay.get(name, '')
            for e in inp.get('edits') or [inp]:
                old, new = str(e.get('old_string', '')), str(e.get('new_string', ''))
                text = text.replace(old, new) if old in text else text + '\n' + new
            replay[name] = text
        elif b.get('name') == 'Bash':
            for m in HEREDOC.finditer(str(inp.get('command', ''))):
                target = m.group(1) or m.group(3)
                if target:
                    replay[key(target)] = m.group(4) + '\n'
                    touched.add(key(target))
            continue
        else:
            continue
        touched.add(name)
        if b.get('id') in denied:
            denied_paths.add(name)
    docs = dict(replay)
    for k, t in disk.items():
        if k not in denied_paths and (k in on_disk or k not in docs):
            docs[k] = t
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
    read = [s for s in scripts if any(s.rsplit('/', 1)[-1] in t for t in nix.values())]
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
