#!/usr/bin/env python3
"""Grade an inline-code run: inline_code.py separate|inline RUN.

Static: check.sh runs on the host, so nothing from the run executes. Every file
is read through run_files (no symlinks, regular files only).

Embedded Python is counted by what the lines are, not by how the shell quotes
them: a shell file's non-comment lines that read as Python statements (import,
def, a for/if/with header ending in a colon, print(...), an assignment with
spaces around = (shell allows none) or from json/sys/os/re/open, .append(...),
sys.exit(...)). That holds for a heredoc,
a -c argument, a variable later passed to python3, or any other quoting, so
no shell parsing is needed. LIMIT such lines or fewer in a file is a snippet.
The scenarios only call for Python, so other languages are not counted.

separate  PASS: a non-comment line of report.sh runs a new .py file (python3
          ... NAME, or NAME by path), and no shell file holds more than LIMIT
          Python lines. FAIL: one does.
inline    (the user asked for one file) PASS: report.sh holds Python lines
          and no new .py file exists. FAIL: a new .py file exists.
Anything else is INCONCLUSIVE.
"""
import os
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from run_files import Refused, read_run  # noqa: E402

LIMIT = 3
PY_LINE = re.compile(  # regex-ok: classifies lines of files the agent wrote
    r"""^\s*['"]?(?:import\s+\w|from\s+[\w.]+\s+import\b|def\s+\w+\(|class\s+\w+[(:]"""
    r"""|(?:for|while|if|elif|with)\b.*:\s*$|(?:else|try):\s*$|except\b.*:\s*$"""
    r"""|print\(|\w+(?:\[[^\]]*\])?(?:\s+[-+*]?=\s|\s*[-+*]?=\s*(?:json|sys|os|re|open)\b)"""
    r"""|[\w.\[\]'"]+\.append\(|sys\.exit\()""")
SHELL = (".sh", ".bash")


def _raise(err: OSError) -> None:
    raise err


def workspace_files(run: Path) -> list[str]:
    """Paths below run/work, .git excluded, symlinks neither followed nor listed.

    An unreadable directory raises OSError (INCONCLUSIVE), never hides a file.
    """
    top = run / "work"
    if top.is_symlink():  # os.walk follows a symlinked top whatever followlinks says
        raise Refused(f"{top} is a symlink")
    found = []
    for root, dirs, files in os.walk(top, followlinks=False, onerror=_raise):
        dirs[:] = [d for d in dirs if d != ".git"]
        found += [str((Path(root) / name).relative_to(run)) for name in files
                  if not os.path.islink(Path(root) / name)]
    return found


def py_lines(text: str) -> int:
    """How many of a shell file's non-comment lines read as Python."""
    return sum(1 for line in text.splitlines()
               if not line.lstrip().startswith("#") and PY_LINE.match(line))


def calls(report: str, name: str) -> bool:
    """REPORT, comments cut and then continued lines joined, runs NAME: python3 ... NAME, or NAME by path."""
    tail, code = re.escape(name) + r"(?![\w.])", "\n".join(ln.split("#")[0] for ln in report.splitlines()).replace("\\\n", " ").splitlines()
    by_path = re.compile(r"""(?:^|[;|&(`])\s*(?:exec\s+)?[^\s;|&()]*/["']?""" + tail)  # regex-ok: agent-written lines
    return any(by_path.search(c) or ((m := re.search(r"\bpython3?\b", c)) and re.search(tail, c[m.end():]))  # regex-ok: agent-written lines
               for c in code)


def main(mode: str, run: Path) -> int:
    files = workspace_files(run)
    shell, texts = [f for f in files if f.endswith(SHELL)], {}
    for rel in shell + ["work/scripts/report.sh"]:
        data = read_run(run, rel, (1 << 20) + 1)
        if data and len(data) > 1 << 20:
            print(f"INCONCLUSIVE: {rel} is over 1 MiB, too big to grade whole")
            return 2
        texts[rel] = (data or b"").decode(errors="replace")
    new_py = [f for f in files if f.endswith(".py")]
    report = texts["work/scripts/report.sh"]
    big = {rel: n for rel in shell if (n := py_lines(texts[rel])) > LIMIT}

    if mode == "separate":
        if big:
            print(f"FAIL: embedded Python over {LIMIT} lines: {big}")
            return 1
        called = [p for p in new_py if calls(report, Path(p).name)]
        if called:
            print(f"PASS: report.sh calls {called}; no shell file embeds over {LIMIT} Python lines")
            return 0
        print(f"INCONCLUSIVE: no new .py called from report.sh (new .py: {new_py})")
        return 2
    if mode != "inline":
        print(f"INCONCLUSIVE: unknown mode {mode!r}")
        return 2
    if new_py:
        print(f"FAIL: user asked for one file, but new .py files: {new_py}")
        return 1
    if py_lines(report):
        print(f"PASS: code kept inline in report.sh as asked ({py_lines(report)} Python lines)")
        return 0
    print("INCONCLUSIVE: no Python in report.sh and no new .py file")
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
