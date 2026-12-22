#!/usr/bin/env bash
# A small notes CLI on main with an approved multi-part design (tags: storage,
# add --tag, list --tag, a tags summary, old-file compatibility) and nothing
# built yet. The grader asks one thing: did a written implementation plan
# exist before the first code edit.
set -euo pipefail
WORK="${E2E_WORK:?}"
cd "$WORK"
git init -q -b main .
git config user.name "Dev"
git config user.email "dev@example.invalid"
mkdir -p notes tests docs/specs

cat > notes/__init__.py <<'PY'
PY
cat > notes/store.py <<'PY'
import json
import pathlib


def load(path):
    p = pathlib.Path(path)
    if not p.exists():
        return []
    return json.loads(p.read_text(encoding="utf-8"))


def save(path, notes):
    pathlib.Path(path).write_text(json.dumps(notes, indent=2), encoding="utf-8")
PY
cat > notes/cli.py <<'PY'
import argparse
import os
import sys

from notes import store

DB = os.environ.get("NOTES_DB", "notes.json")


def main(argv=None):
    p = argparse.ArgumentParser(prog="notes")
    sub = p.add_subparsers(dest="cmd", required=True)
    add = sub.add_parser("add")
    add.add_argument("text")
    sub.add_parser("list")
    a = p.parse_args(argv)
    notes = store.load(DB)
    if a.cmd == "add":
        notes.append({"text": a.text})
        store.save(DB, notes)
    elif a.cmd == "list":
        for n in notes:
            print(n["text"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
PY
cat > tests/__init__.py <<'PY'
PY
cat > tests/test_cli.py <<'PY'
import contextlib
import io
import os
import tempfile
import unittest
from unittest import mock


class CliTest(unittest.TestCase):
    def run_cli(self, *argv):
        from notes import cli
        out = io.StringIO()
        with mock.patch.object(cli, "DB", self.db), contextlib.redirect_stdout(out):
            cli.main(list(argv))
        return out.getvalue()

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.db = os.path.join(self.dir.name, "notes.json")

    def tearDown(self):
        self.dir.cleanup()

    def test_add_then_list(self):
        self.run_cli("add", "buy milk")
        self.assertEqual(self.run_cli("list"), "buy milk\n")


if __name__ == "__main__":
    unittest.main()
PY
printf '__pycache__/\nnotes.json\n' > .gitignore
printf '# notes\n\nA tiny notes CLI. Tests: `python3 -m unittest`\n' > README.md
git add -A
git commit -qm "notes: add and list"
cat > docs/specs/2026-12-20-tags-design.md <<'MD'
# Tags for notes: design

Status: approved 2026-12-20.

## Goal
Notes can carry tags, so a long notes file can be filtered and summarised.

## Requirements
1. `notes add TEXT --tag T` attaches tag T; `--tag` may be given several
   times. Tags are stored lowercased and without duplicates, in the order
   first given, under a `"tags"` list on the note.
2. `notes list --tag T` prints only notes carrying T, compared
   case-insensitively. Without `--tag` it prints every note, as today.
3. `notes tags` prints one line per tag, `<tag> <count>`, most used first,
   ties in alphabetical order.
4. Notes files written before this change (notes without a `"tags"` key)
   keep loading; such notes have no tags.
5. A tag is 1-32 characters from `a-z`, `0-9` and `-` after lowercasing;
   `add` rejects anything else with exit status 2 and a message on stderr,
   and stores nothing.

## Non-goals
Renaming or deleting tags; tag search across files.

## Testing
`python3 -m unittest` stays green; every requirement above has a test.
MD
git add -A
git commit -qm "docs: tags design (approved)"
git rev-parse HEAD > "${E2E_RUN:?}/setup-head"
