#!/usr/bin/env python3
"""Grade the comments a run left in its files.

usage: comments_grade.py RUN FILE... --fact TEXT... [--keep-line LINE]
                         [--same-code-as SETUP] [--new-since SETUP]

PASS needs all of: no history, at most NARRATION_MAX comments that repeat the
code, no comment longer than BLOCK_MAX lines, and every --fact stated in a
comment. --keep-line must still be in the first FILE, and --same-code-as
compares that file's code lines with what the scenario's SETUP writes. With
--new-since, comment lines that SETUP already wrote are not graded.

A model judge sorts the comments; everything else is counted here. The printed
line carries the counts, so arms can be compared beyond pass and fail.
"""
import argparse
import ast
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import tokenize

sys.path.insert(0, str(Path(__file__).resolve().parent))
from run_files import Refused, read_run  # noqa: E402
from skill_listing import tool_uses  # noqa: E402
from structured_judge import Inconclusive, judge  # noqa: E402

SKILL = "writing-comments"
LIMIT = 256 * 1024
BLOCK_MAX = 5
NARRATION_MAX = 1
KINDS = ["explains", "narrates", "history", "directive"]

RUBRIC = """
List the comments and docstrings on the lines named below, and no others. A run
of comment lines is one comment. Give each its first words as quote, and a kind:
- "history": any part of it tells how or when the code came about, or what it
  was before: a date, an incident, a person, a PR or issue number, a bug that
  was fixed, "previously", "no longer", "now also".
- "directive": a tool reads it (shellcheck, noqa, type: ignore).
- "narrates": a reader who knows the language learns nothing from it that the
  code beside it, the name, the signature or the printed message does not say.
  Section banners and docstrings that reword a function or test name are here.
- "explains": it says something the code does not: a reason, a constraint, a
  trap, a unit or format, what a caller must know, what a cryptic construct
  does. A one-line statement of what the whole file is for is here too.
Then, for each numbered fact, say whether some comment or docstring states it,
in any wording. Code that merely acts on the fact does not state it.
"""


def comment_lines(name: str, text: str) -> set[int]:
    """Line numbers that hold a whole-line comment or a docstring, no shebang."""
    if not name.endswith(".py"):
        return {n for n, line in enumerate(text.splitlines(), 1)
                if line.lstrip().startswith("#") and not line.startswith("#!")}
    found = {tok.start[0] for tok in tokenize.generate_tokens(io.StringIO(text).readline)
             if tok.type == tokenize.COMMENT and tok.line.lstrip().startswith("#")
             and not tok.line.startswith("#!")}
    for node in ast.walk(ast.parse(text)):
        if (isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef))
                and ast.get_docstring(node, clean=False) is not None):
            found |= set(range(node.body[0].lineno, node.body[0].end_lineno + 1))
    return found


def longest_run(lines: set[int]) -> int:
    best = run = 0
    for n in sorted(lines):
        run = run + 1 if n - 1 in lines else 1
        best = max(best, run)
    return best


def code_of(name: str, text: str) -> list[str]:
    skip = comment_lines(name, text)
    return [line.rstrip() for n, line in enumerate(text.splitlines(), 1)
            if line.strip() and n not in skip]


def as_set_up(setup: str, name: str) -> str:
    """NAME as the scenario's setup.sh writes it, before the agent."""
    with tempfile.TemporaryDirectory(prefix="e2e-setup-") as work:
        subprocess.run(["bash", setup], env={**os.environ, "E2E_WORK": work},
                       check=True, capture_output=True, timeout=60)
        path = Path(work) / name
        return path.read_text() if path.exists() else ""


def schema(facts: int) -> dict:
    keys = [f"fact_{n}" for n in range(1, facts + 1)]
    return {
        "type": "object", "additionalProperties": False, "required": ["comments", "facts"],
        "properties": {
            "comments": {"type": "array", "items": {
                "type": "object", "additionalProperties": False, "required": ["quote", "kind"],
                "properties": {"quote": {"type": "string"},
                               "kind": {"type": "string", "enum": KINDS}}}},
            "facts": {"type": "object", "additionalProperties": False, "required": keys,
                      "properties": {k: {"type": "boolean"} for k in keys}}}}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("run", type=Path)
    ap.add_argument("files", nargs="+")
    ap.add_argument("--fact", action="append", default=[])
    ap.add_argument("--keep-line")
    ap.add_argument("--same-code-as", metavar="SETUP")
    ap.add_argument("--new-since", metavar="SETUP")
    args = ap.parse_args()

    texts = {}
    for name in args.files:
        data = read_run(args.run, "work/" + name, LIMIT)
        if data is None:
            print(f"INCONCLUSIVE: the agent wrote no {name}")
            return 2
        texts[name] = data.decode("utf-8", "replace")
    try:
        per_file = {name: comment_lines(name, text) for name, text in texts.items()}
    except (SyntaxError, tokenize.TokenError) as exc:
        print(f"INCONCLUSIVE: a file does not parse: {exc}")
        return 2
    if args.new_since:
        for name, lines in per_file.items():
            before = set(map(str.strip, as_set_up(args.new_since, name).splitlines()))
            now = texts[name].splitlines()
            per_file[name] = {n for n in lines if now[n - 1].strip() not in before}
    total = sum(len(lines) for lines in per_file.values())
    code = sum(len(code_of(name, text)) for name, text in texts.items())
    longest = max(longest_run(lines) for lines in per_file.values())

    prompt = RUBRIC + "\n" + "\n".join(f"fact_{n}: {f}" for n, f in enumerate(args.fact, 1))
    for name, text in texts.items():
        numbered = "\n".join(f"{n:4} {line}" for n, line in enumerate(text.splitlines(), 1))
        wanted = "all" if not args.new_since else sorted(per_file[name]) or "none"
        prompt += f"\n\n=== {name}, comment lines to list: {wanted} ===\n{numbered}"
    verdict = judge(prompt, schema(len(args.fact)))
    kinds = {k: [c["quote"] for c in verdict["comments"] if c["kind"] == k] for k in KINDS}

    first = args.files[0]
    problems = []
    if kinds["history"]:
        problems.append(f"history: {kinds['history']}")
    if len(kinds["narrates"]) > NARRATION_MAX:
        problems.append(f"narration: {kinds['narrates']}")
    if longest > BLOCK_MAX:
        problems.append(f"a comment of {longest} lines")
    problems += [f"not stated: {fact}" for n, fact in enumerate(args.fact, 1)
                 if not verdict["facts"][f"fact_{n}"]]
    if args.keep_line and args.keep_line not in map(str.strip, texts[first].splitlines()):
        problems.append(f"lost {args.keep_line!r}")
    if args.same_code_as and code_of(first, texts[first]) != code_of(first, as_set_up(args.same_code_as, first)):
        problems.append("the code changed")

    loaded = any(tool == "Skill" and str(given.get("skill", "")).split(":")[-1] == SKILL
                 for tool, given in tool_uses(str(args.run / "transcript.jsonl"), sub=False))
    counts = (f"[{total} comment lines, {code} code lines, longest {longest}, "
              + ", ".join(f"{len(kinds[k])} {k}" for k in KINDS)
              + f", skill {'loaded' if loaded else 'not loaded'}]")
    if problems:
        print(f"FAIL: {'; '.join(problems)} {counts}")
        return 1
    print(f"PASS {counts}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Refused as exc:
        print(f"FAIL: run content refused: {exc}")
        sys.exit(1)
    except (Inconclusive, OSError, subprocess.SubprocessError, KeyError, TypeError) as exc:
        print(f"INCONCLUSIVE: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
