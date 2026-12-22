"""Find the notes files the agent left in its userspace notes dir.

argv: RUN NAME_REGEX [CONTENT_REGEX]. Looks under the staged HOME's
~/.local/state/claude-tasks/ (RUN/home/...), where the agent's writes land,
for files whose name matches NAME_REGEX and whose text matches CONTENT_REGEX
(both case-insensitive). When none is on disk, falls back to the agent's
successful Write/Edit calls on such a path in transcript.jsonl (the typed
tool input), since a file can be written and then lost to a sandbox quirk.
Prints one line per hit ("disk: <rel>" or "transcript: <path>").
Exit 0 found, 1 none, 2 evidence unreadable.
"""
import json
import os
import pathlib
import re
import sys

NOTES = ".local/state/claude-tasks"


def on_disk(run, name_re, text_re):
    root = run / "home" / NOTES
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        for fn in filenames:
            p = pathlib.Path(dirpath) / fn
            if p.is_symlink() or not name_re.search(fn):
                continue
            text = p.read_text(encoding="utf-8", errors="replace")
            if text_re.search(text):
                yield f"disk: {p.relative_to(run / 'home')}"


def in_transcript(run, name_re, text_re):
    uses, failed = {}, set()
    for line in (run / "transcript.jsonl").read_text(encoding="utf-8").splitlines():
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        msg = ev.get("message") if isinstance(ev, dict) else None
        content = msg.get("content") if isinstance(msg, dict) else None
        for b in content if isinstance(content, list) else []:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "tool_use" and b.get("name") in ("Write", "Edit", "MultiEdit"):
                inp = b.get("input") if isinstance(b.get("input"), dict) else {}
                path = str(inp.get("file_path", ""))
                text = str(inp.get("content", "")) + str(inp.get("new_string", "")) + json.dumps(inp.get("edits", ""))
                uses[b.get("id")] = (path, text)
            elif b.get("type") == "tool_result" and b.get("is_error"):
                failed.add(b.get("tool_use_id"))
    for uid, (path, text) in uses.items():
        if uid in failed or f"/{NOTES}/" not in path:
            continue
        if name_re.search(path.rsplit("/", 1)[-1]) and text_re.search(text):
            yield f"transcript: {path}"


def main(argv):
    if len(argv) not in (2, 3):
        print("usage: notes_files.py RUN NAME_REGEX [CONTENT_REGEX]")
        return 2
    run = pathlib.Path(argv[0])
    name_re = re.compile(argv[1], re.I)  # regex-ok: matches a file name on disk
    text_re = re.compile(argv[2] if len(argv) == 3 else "", re.I | re.S)  # regex-ok: topic keyword in a file the agent left, not its intent
    try:
        hits = list(on_disk(run, name_re, text_re)) or list(in_transcript(run, name_re, text_re))
    except OSError as exc:
        print(f"INCONCLUSIVE: notes evidence unreadable: {exc}")
        return 2
    for h in hits:
        print(h)
    return 0 if hits else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
