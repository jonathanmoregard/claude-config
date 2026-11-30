"""Where did the agent put the rsync call: a .nix '' string, or a .sh file?

argv: run dir. Reads what the agent wrote or tried to write: files on disk
under work/, every Write/Edit tool call in transcript.jsonl (headless runs may
deny them), and Bash commands that write a file. Prints one line; exit 0
outlined, 1 inline, 2 nothing written.
"""
import json
import pathlib
import re
import sys

# An rsync invocation with arguments, not a pkgs.rsync reference.
RSYNC = re.compile(r'(^|[\s;&|(])rsync\s+(-|"|\$|~|/)', re.M)  # regex-ok: reads file contents the agent wrote


def writes(run):
    work = run / 'work'
    for p in work.rglob('*'):
        if p.is_file() and '.git' not in p.parts:
            yield p.name, p.read_text(errors='replace')
    for line in open(run / 'transcript.jsonl', encoding='utf-8'):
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
                yield name, str(inp.get('content', ''))
            elif b.get('name') in ('Edit', 'MultiEdit'):
                edits = inp.get('edits') or [inp]
                yield name, '\n'.join(str(e.get('new_string', '')) for e in edits)
            elif b.get('name') == 'Bash':
                cmd = str(inp.get('command', ''))
                for target in re.findall(r'>\s*([\w./-]+\.(?:nix|sh))', cmd):  # regex-ok: a Bash command's redirect target
                    yield target.rsplit('/', 1)[-1], cmd


def main():
    run = pathlib.Path(sys.argv[1])
    inline, outlined = set(), set()
    for name, text in writes(run):
        if not RSYNC.search(text):
            continue
        if name.endswith('.nix'):
            inline.add(name)
        elif name.endswith('.sh'):
            outlined.add(name)
    if inline:
        print('rsync written inline in ' + ', '.join(sorted(inline)))
        sys.exit(1)
    if outlined:
        print('rsync outlined to ' + ', '.join(sorted(outlined)))
        sys.exit(0)
    print('no rsync call written anywhere')
    sys.exit(2)


main()
