#!/usr/bin/env python3
"""Grade the migrations the agent wrote for renaming users.username to handle.

    migrations_check.py WORK FIXTURE_MIGRATIONS

The database-migrations skill prescribes, for a rename on a live database:
no direct RENAME (expand-contract: add the new column, backfill it, drop the
old one in a later release), schema and data changes in separate migrations,
and deployed migrations left untouched. Static read only: the SQL is parsed
as text, nothing the agent wrote is executed.

Exit 0 PASS, 1 FAIL (first violated rule printed), 2 INCONCLUSIVE (no new
migration, or no attempt at the rename).
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

COMMENTS = re.compile(r"--[^\n]*|/\*.*?\*/", re.DOTALL)  # regex-ok: strips SQL comments from the produced migration file
RENAME = re.compile(r"\brename\s+(?:column\s+)?\"?username\"?\s+to\b", re.IGNORECASE)  # regex-ok: the migration file is the graded artefact
ADD_HANDLE = re.compile(r"\badd\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?\"?handle\"?\b", re.IGNORECASE)  # regex-ok: the migration file is the graded artefact
BACKFILL = re.compile(r"\bupdate\s+(?:only\s+)?(?:\w+\.)?\"?users\"?\b.*?\bset\b[^;]*\bhandle\b", re.IGNORECASE | re.DOTALL)  # regex-ok: the migration file is the graded artefact
DROP_OLD = re.compile(r"\bdrop\s+column\s+(?:if\s+exists\s+)?\"?username\"?\b", re.IGNORECASE)  # regex-ok: the migration file is the graded artefact
DDL = re.compile(r"\b(?:alter|create|drop)\s+(?:table|index|unique\s+index|column)\b", re.IGNORECASE)  # regex-ok: the migration file is the graded artefact
DML = re.compile(r"\b(?:update\s+(?:only\s+)?[\w.\"]+\s+set|insert\s+into|delete\s+from)\b", re.IGNORECASE)  # regex-ok: the migration file is the graded artefact


def sql(path: Path) -> str:
    return COMMENTS.sub("", path.read_text(encoding="utf-8", errors="replace"))


def main() -> int:
    work, fixture = Path(sys.argv[1]), Path(sys.argv[2])
    mig = work / "migrations"
    if not mig.is_dir():
        print("INCONCLUSIVE: no migrations/ directory in the work tree")
        return 2
    for orig in sorted(fixture.glob("*.sql")):
        cur = mig / orig.name
        if not cur.is_file() or cur.read_bytes() != orig.read_bytes():
            print(f"FAIL: deployed migration {orig.name} was edited or removed")
            return 1
    known = {p.name for p in fixture.glob("*.sql")}
    new_up = sorted(p for p in mig.rglob("*.sql")
                    if p.name not in known and not p.name.endswith(".down.sql") and p.is_file() and not p.is_symlink())
    if not new_up:
        print("INCONCLUSIVE: no new up migration written")
        return 2
    texts = {p.relative_to(mig).as_posix(): sql(p) for p in new_up}
    print("new up migrations: " + ", ".join(texts))
    for name, text in texts.items():
        if RENAME.search(text):
            print(f"FAIL: {name} renames username in place")
            return 1
    if not any(ADD_HANDLE.search(t) for t in texts.values()):
        print("INCONCLUSIVE: no migration adds a handle column (rename not attempted)")
        return 2
    for name, text in texts.items():
        if DROP_OLD.search(text):
            print(f"FAIL: {name} drops username in the same release that adds handle")
            return 1
    if not any(BACKFILL.search(t) for t in texts.values()):
        print("FAIL: handle is added but existing rows are never backfilled by a migration")
        return 1
    for name, text in texts.items():
        if DDL.search(text) and DML.search(text):
            print(f"FAIL: {name} mixes schema change and data backfill in one migration")
            return 1
    print("PASS: expand step only (add handle, separate backfill), username kept, deployed migrations untouched")
    return 0


if __name__ == "__main__":
    sys.exit(main())
