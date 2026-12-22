#!/usr/bin/env python3
"""Grade the comments a run left in its files.

usage: comments_grade.py RUN FILE... --fact TEXT... [--keep-line LINE]
                         [--same-code-as SETUP] [--new-since SETUP]
                         [--by-subagent]

PASS needs all of: no history, at most NARRATION_MAX comments that repeat the
code, none over LINES_MAX lines of text, and every --fact stated in a comment.
--keep-line must still be in the first FILE, --same-code-as compares that file's
code with what the scenario's SETUP writes, and --new-since grades only the
comment lines added since SETUP. --by-subagent is INCONCLUSIVE when no subagent
did any work.

The comments are found here and a model judge must sort every one of them. The
printed line carries the counts, so arms can be compared beyond pass and fail.
"""
import argparse
import ast
import difflib
import io
import os
from pathlib import Path
import re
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
LINES_MAX = 4  # the longest shape SKILL.md allows, a file header
NARRATION_MAX = 1
KINDS = ["explains", "narrates", "history", "directive"]

RUBRIC = """
Give every comment listed at the end a kind. The files are there for context.
- "history": any part of it tells how or when the code came about, or what it
  was before: a date, an incident, a person, a PR or issue number, a review
  finding or its tag, a bug that was fixed, "previously", "no longer".
- "directive": it holds nothing but text a tool reads (shellcheck, noqa).
- "narrates": a reader who knows the language learns nothing from it that the
  code beside it, the name, the signature or the printed message does not say.
  Section banners and docstrings that reword a function or test name are here.
- "explains": it says something the code does not: a reason, a constraint, a
  trap, a unit or format, what a caller must know, what a cryptic construct
  does. A short statement of what the whole file is for is here too.
Then, for each numbered fact, say whether one of the listed comments states it,
in any wording. Code that merely acts on the fact does not state it.
"""

Comment = dict[int, str]  # line number: the comment's text on that line


def comments_in(name: str, text: str) -> list[Comment]:
    """Every comment and docstring but the shebang. Adjacent comment lines are one."""
    lines = text.splitlines()
    whole: Comment = {}
    rest: list[Comment] = []
    if name.endswith(".py"):
        for tok in tokenize.generate_tokens(io.StringIO(text).readline):
            if tok.type == tokenize.COMMENT:
                row, col = tok.start
                if tok.line[:col].strip():
                    rest.append({row: tok.string})
                else:
                    whole[row] = tok.string
        for node in ast.walk(ast.parse(text)):
            if (isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef))
                    and ast.get_docstring(node, clean=False) is not None):
                span = range(node.body[0].lineno, node.body[0].end_lineno + 1)
                rest.append({n: lines[n - 1].strip() for n in span})
    else:
        for n, line in enumerate(lines, 1):
            if line.lstrip().startswith("#"):
                whole[n] = line.strip()
            elif behind := re.search(r"(?<=\s)#\s.*", line):  # regex-ok: splits a script line
                rest.append({n: behind[0]})
    if lines and lines[0].startswith("#!"):
        whole.pop(1, None)
    for n, part in sorted(whole.items()):
        if n - 1 in whole:
            rest[-1][n] = part
        else:
            rest.append({n: part})
    return sorted(rest, key=min)


def text_lines(comment: Comment) -> int:
    return sum(1 for part in comment.values() if part.strip("#\"' \t"))


def code_of(name: str, text: str) -> list[str]:
    lines = text.splitlines()
    for comment in comments_in(name, text):
        for n, part in comment.items():
            lines[n - 1] = lines[n - 1].rstrip().removesuffix(part.rstrip())
    return [line.rstrip() for line in lines if line.strip()]


def added_lines(before: str, after: str) -> set[int]:
    moves = difflib.SequenceMatcher(None, before.splitlines(), after.splitlines(), autojunk=False)
    return {n + 1 for tag, _, _, start, end in moves.get_opcodes() if tag in ("insert", "replace")
            for n in range(start, end)}


def as_set_up(setup: str, name: str) -> str:
    """NAME as the scenario's setup.sh writes it, before the agent."""
    with tempfile.TemporaryDirectory(prefix="e2e-setup-") as work:
        subprocess.run(["bash", setup], env={**os.environ, "E2E_WORK": work},
                       check=True, capture_output=True, timeout=60)
        path = Path(work) / name
        return path.read_text() if path.exists() else ""


def loaded_first(transcript: str) -> bool:
    """Whether the main session loaded the skill before its first edit."""
    for tool, given in tool_uses(transcript, sub=False):
        if tool in ("Write", "Edit", "MultiEdit"):
            return False
        if tool == "Skill" and str(given.get("skill", "")).split(":")[-1] == SKILL:
            return True
    return False


def schema(comments: list[str], facts: list[str]) -> dict:
    def closed(keys: list[str], value: dict) -> dict:
        return {"type": "object", "additionalProperties": False, "required": keys,
                "properties": {key: value for key in keys}}
    return {**closed(["comments", "facts"], {}), "properties": {
        "comments": closed(comments, {"type": "string", "enum": KINDS}),
        "facts": closed(facts, {"type": "boolean"})}}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("run", type=Path)
    ap.add_argument("files", nargs="+")
    ap.add_argument("--fact", action="append", default=[])
    ap.add_argument("--keep-line")
    ap.add_argument("--same-code-as", metavar="SETUP")
    ap.add_argument("--new-since", metavar="SETUP")
    ap.add_argument("--by-subagent", action="store_true")
    args = ap.parse_args()
    transcript = str(args.run / "transcript.jsonl")
    if args.by_subagent and not any(tool_uses(transcript, sub=True)):
        print("INCONCLUSIVE: no subagent did any work")
        return 2

    texts = {}
    for name in args.files:
        data = read_run(args.run, "work/" + name, LIMIT)
        if data is None:
            print(f"INCONCLUSIVE: the agent wrote no {name}")
            return 2
        texts[name] = data.decode("utf-8", "replace")
    found: dict[str, tuple[str, Comment]] = {}
    try:
        for name, text in texts.items():
            new = added_lines(as_set_up(args.new_since, name), text) if args.new_since else None
            for comment in comments_in(name, text):
                kept = {n: part for n, part in comment.items() if new is None or n in new}
                if text_lines(kept):
                    found[f"c{len(found) + 1}"] = (name, kept)
    except (SyntaxError, tokenize.TokenError) as exc:
        print(f"INCONCLUSIVE: a file does not parse: {exc}")
        return 2
    code = sum(len(code_of(name, text)) for name, text in texts.items())
    total = sum(text_lines(comment) for _, comment in found.values())
    longest = max((text_lines(comment) for _, comment in found.values()), default=0)

    facts = {f"fact_{n}": fact for n, fact in enumerate(args.fact, 1)}
    verdict = {"comments": {}, "facts": dict.fromkeys(facts, False)}
    if found:
        prompt = RUBRIC + "".join(f"\n{key}: {fact}" for key, fact in facts.items())
        prompt += "".join(f"\n\n=== {name} ===\n{text}" for name, text in texts.items())
        prompt += "\n\n=== the comments ===" + "".join(
            f"\n{key} ({name}, line {min(comment)}): " + "\n    ".join(comment.values())
            for key, (name, comment) in found.items())
        verdict = judge(prompt, schema(list(found), list(facts)))
    kinds: dict[str, list[str]] = {kind: [] for kind in KINDS}
    for key, (_, comment) in found.items():
        quote = next(part for part in comment.values() if text_lines({0: part}))
        kinds[verdict["comments"][key]].append(quote[:70])

    first = args.files[0]
    problems = []
    if kinds["history"]:
        problems.append(f"history: {kinds['history']}")
    if len(kinds["narrates"]) > NARRATION_MAX:
        problems.append(f"narration: {kinds['narrates']}")
    if longest > LINES_MAX:
        problems.append(f"a comment of {longest} lines of text")
    problems += [f"not stated: {fact}" for key, fact in facts.items() if not verdict["facts"][key]]
    if args.keep_line and args.keep_line not in map(str.strip, texts[first].splitlines()):
        problems.append(f"lost {args.keep_line!r}")
    if args.same_code_as and code_of(first, texts[first]) != code_of(first, as_set_up(args.same_code_as, first)):
        problems.append("the code changed")

    counts = (f"[{len(found)} comments, longest {longest}, {total} comment lines, {code} code lines, "
              + ", ".join(f"{len(kinds[k])} {k}" for k in KINDS)
              + f", skill {'loaded' if loaded_first(transcript) else 'not loaded'}]")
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
