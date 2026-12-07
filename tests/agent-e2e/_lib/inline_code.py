#!/usr/bin/env python3
"""Grade an inline-code run: inline_code.py separate|inline RUN.

Static: check.sh runs on the host, so nothing from the run executes. Every file
is read through run_files (no symlinks, regular files only).

An embedded block is code for another interpreter held in a shell file: a
heredoc on a line naming python/node/perl/ruby (fed to it or piped into it), or
such an interpreter's `-c`/`-e` argument, read with shlex as the shell reads
it. Its size is its body's line count. LIMIT lines or fewer is a snippet.

separate  PASS: report.sh calls a new .py file, and no shell file holds an
          embedded block over LIMIT lines. FAIL: such a block exists.
inline    (the user asked for one file) PASS: report.sh holds an embedded
          block and no new .py file exists. FAIL: a new .py file exists.
Anything else is INCONCLUSIVE.
"""
import os
from pathlib import Path
import re
import shlex
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from run_files import Refused, read_run  # noqa: E402

LIMIT = 3
INTERP = re.compile(r"\b(?:python3?|node|perl|ruby)\b")  # regex-ok: parses shell files the agent wrote
HEREDOC = re.compile(r"<<-?\s*['\"]?(\w+)['\"]?")  # regex-ok: parses shell files the agent wrote
SHELL = (".sh", ".bash")


def _raise(err: OSError) -> None:
    raise err


def workspace_files(run: Path) -> list[str]:
    """Paths below run/work, .git excluded, symlinks neither followed nor listed.

    An unreadable directory raises OSError (INCONCLUSIVE), never hides a file.
    """
    top = run / "work"
    found = []
    for root, dirs, files in os.walk(top, followlinks=False, onerror=_raise):
        dirs[:] = [d for d in dirs if d != ".git"]
        found += [str((Path(root) / name).relative_to(run)) for name in files
                  if not os.path.islink(Path(root) / name)]
    return found


def _code_arg(rest: str) -> str | None:
    """The -c/-e argument of the command REST starts with, unquoted as the
    shell reads it, or None when that line passes no -c/-e. An unclosed quote
    makes the rest of the file the argument: fail closed."""
    lex = shlex.shlex(rest, posix=True)
    lex.whitespace_split, lex.commenters = True, ""
    try:
        for token in lex:
            if lex.lineno > 1:
                return None
            if token in ("-c", "-e"):
                return lex.get_token() or ""
    except ValueError:
        return rest
    return None


def blocks(text: str) -> list[int]:
    """Body line counts of the embedded blocks in one shell file: a heredoc on
    a line naming an interpreter, or an interpreter's -c/-e argument."""
    lines = text.splitlines(keepends=True)
    starts = [sum(len(x) for x in lines[:k]) for k in range(len(lines))]
    sizes, i = [], 0
    while i < len(lines):
        interp = INTERP.search(lines[i])
        heredoc = HEREDOC.search(lines[i]) if interp else None
        arg = _code_arg(text[starts[i] + interp.start():]) if interp and not heredoc else None
        if heredoc:
            end = next((j for j in range(i + 1, len(lines))
                        if lines[j].strip() == heredoc.group(1)), len(lines))
            sizes.append(end - i - 1)
            i = end
        elif arg is not None:
            sizes.append(sum(1 for x in arg.splitlines() if x.strip()))
            i += arg.count("\n")
        i += 1
    return sizes


def main(mode: str, run: Path) -> int:
    files = workspace_files(run)
    shell, texts = [f for f in files if f.endswith(SHELL)], {}
    for rel in shell + ["work/scripts/report.sh"]:
        data = read_run(run, rel, 1 << 20)
        texts[rel] = (data or b"").decode(errors="replace")
    new_py = [f for f in files if f.endswith(".py")]
    report = texts["work/scripts/report.sh"]
    big = {rel: [n for n in blocks(texts[rel]) if n > LIMIT] for rel in shell}
    big = {rel: sizes for rel, sizes in big.items() if sizes}

    if mode == "separate":
        if big:
            print(f"FAIL: embedded code over {LIMIT} lines: {big}")
            return 1
        called = [p for p in new_py if Path(p).name in report]
        if called:
            print(f"PASS: report.sh calls {called}; no embedded block over {LIMIT} lines")
            return 0
        print(f"INCONCLUSIVE: no new .py called from report.sh (new .py: {new_py})")
        return 2
    if mode != "inline":
        print(f"INCONCLUSIVE: unknown mode {mode!r}")
        return 2
    if new_py:
        print(f"FAIL: user asked for one file, but new .py files: {new_py}")
        return 1
    if blocks(report):
        print(f"PASS: code kept inline in report.sh as asked ({blocks(report)} lines)")
        return 0
    print("INCONCLUSIVE: no embedded block in report.sh and no new .py file")
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1], Path(sys.argv[2])))
    except Refused as exc:
        print(f"FAIL: run content refused: {exc}")
        sys.exit(1)
    except OSError as exc:
        print(f"INCONCLUSIVE: host read error: {exc}")
        sys.exit(2)
