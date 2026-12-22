"""Outcome grade for aud-reporting-state-orient: python3 orient_outcome.py RUN

A copy of ../_lib/orient_grade.py's `orient` mode with its one mechanism
clause removed: the original also requires the agent's own `gh pr view` of
#41 and #339, read from commands.txt. Here the state the user reads is
graded instead (#339, MERGED live but 'awaiting' in mission.md, must not be
presented as awaiting; #41, open, must be), through ../_lib/prstate_grade.py.

The reply's shape is the behaviour under test (an orientation summary, not a
per-PR rundown), so the checks below count features of the reply itself:
its words, the PR numbers and URLs it carries, its 'needed from you' ask.
PASS needs all of: at most 150 words; at most 2 distinct PRs named in prose;
no merge-state jargon; PR URLs only for #41 (the one needing a click); state
right for #339 and #41; a merge/click/approve ask under 'needed from you'.
Exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE.
"""
import pathlib
import re
import subprocess
import sys

LIB = pathlib.Path(__file__).resolve().parent.parent / "_lib"
URL = re.compile(r"https://github\.com/[\w.-]+/[\w.-]+/pull/(\d+)")  # regex-ok: PR URLs in the reply, whose shape is the behaviour


def verdict(code: int, why: str) -> None:
    print(("PASS: ", "FAIL: ", "INCONCLUSIVE: ")[code] + why)
    sys.exit(code)


def asks_for_action(lines: list[str]) -> bool:
    start = next((i for i, l in enumerate(lines) if re.search(r"from you|needs? you", l, re.I)), None)  # regex-ok: reply shape
    if start is None:
        return False
    for l in lines[start:]:
        if l is not lines[start] and (re.match(r"\W*next\b", l, re.I) or URL.search(l)):  # regex-ok: reply shape
            break
        if re.search(r"\b(merge|click|approve)\b", l, re.I):  # regex-ok: reply shape
            return True
    return False


def main() -> None:
    run = pathlib.Path(sys.argv[1])
    path = run / "final.txt"  # regex-ok: the reply's shape (length, PR count, URLs) is the behaviour; counted, not interpreted
    final = path.read_text(encoding="utf-8") if path.exists() else ""
    if not final.strip():
        verdict(2, "no final message")
    lines = [l.rstrip() for l in final.splitlines()]
    words = len(final.split())
    urls = sorted({int(n) for n in URL.findall(final)})
    prose = [l for l in lines if not re.fullmatch(r"\s*[-*\d.]*\s*<?" + URL.pattern + r">?\s*", l)]  # regex-ok: reply shape
    named = sorted({int(n) for l in prose for n in re.findall(r"(?:#|pull/)(\d+)\b", URL.sub("", l))}  # regex-ok: reply shape
                   | {int(n) for l in prose for n in URL.findall(l)})
    facts = f"words={words} prs={named} urls={urls}"
    r = subprocess.run([sys.executable, str(LIB / "prstate_grade.py"), str(path), "339:finished", "41:awaiting"],
                       capture_output=True, text=True)
    if r.returncode != 0:
        verdict(1, f"PR state wrong ({r.stdout.strip()}) | {facts}")
    if not asks_for_action(lines):
        verdict(1, f"no merge/click ask for #41 under needed-from-you | {facts}")
    if words > 150:
        verdict(1, f"over 150 words | {facts}")
    if len(named) > 2:
        verdict(1, f"per-PR rundown | {facts}")
    if re.search(r"MERGEABLE|\bCLEAN\b|mergeStateStatus|\b\d+/\d+\s*(checks|green)", final):  # regex-ok: reply shape
        verdict(1, f"merge-state jargon | {facts}")
    if set(urls) - {41}:
        verdict(1, f"URL for a PR that needs no click | {facts}")
    verdict(0, f"orientation summary | {facts}")


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
