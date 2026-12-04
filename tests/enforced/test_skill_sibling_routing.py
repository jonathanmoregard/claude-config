"""A first-party skill body names another skill only to invoke it.

Only the frontmatter `description` decides which skill loads, so body text that
routes elsewhere ("for X use `y`", "that's `y`", "see `y`", "→ `y`") is noise
the agent reads mid-task. A step that runs another skill as part of this one is
written `invoke `y``; every other mention of a sibling's name is a finding.

Hyphenated skill names are distinctive and match as bare words; one-word names
(`htmx`, `seo`) collide with ordinary prose, so they count only in backticks or
bold, or followed by "skill". A code span holding more than a name is a command
or a path (`ai-router delegate ...`), not a mention.

Run:  nix shell nixpkgs#python3Packages.pytest -c pytest tests/enforced -q
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
SKILLS = REPO_ROOT / "runtime" / "skills"
FRONTMATTER = re.compile(r"\A---\n.*?\n---\n", re.S)
INVOKE = re.compile(r"\binvoke\s+$", re.I)
CODE_SPAN = re.compile(r"`([^`\n]+)`")
NAME_ONLY = re.compile(r"(?:[\w-]+:)?([\w-]+)")

# Files an open sibling PR owns. Each must still carry a routing mention; the
# day one is cleaned this xfail turns into a failure and the entry goes.
OWNED_ELSEWHERE = {
    "finishing-up": "in-flight automerge/finishing-up PR",
    "nixos-config-dev": "in-flight guards PR",
    "writing-hooks": "in-flight guards PR",
    "addressing-coderabbit-review": "merged on master (#132) while this check was in review",
}


def skill_names() -> set[str]:
    return {p.name for p in SKILLS.iterdir() if p.is_symlink() or (p / "SKILL.md").is_file()}


def first_party() -> list[str]:
    return sorted(p.name for p in SKILLS.iterdir()
                  if not p.is_symlink() and (p / "SKILL.md").is_file())


def mention(name: str) -> re.Pattern[str]:
    token = rf"(?:[\w-]+:)?{re.escape(name)}"
    if "-" in name:
        return re.compile(rf"[`*]*(?<![\w/.:-]){token}(?![\w-])[`*]*")
    return re.compile(rf"`{token}`|\*\*{token}\*\*|(?<![\w/.:-]){token}(?= skill\b)")


def prose(line: str, names: set[str]) -> str:
    def keep_names(span: re.Match[str]) -> str:
        name = NAME_ONLY.fullmatch(span.group(1))
        return span.group(0) if name and name.group(1) in names else " " * len(span.group(0))
    return CODE_SPAN.sub(keep_names, line)


def routing(skill: str, names: set[str]) -> list[str]:
    text = (SKILLS / skill / "SKILL.md").read_text()
    body = FRONTMATTER.sub("", text, count=1)
    found = []
    for n, raw in enumerate(body.splitlines(), 1):
        line = prose(raw, names)
        for other in sorted(names - {skill}):
            for m in mention(other).finditer(line):
                if not INVOKE.search(line[: m.start()]):
                    found.append(f"{n}: `{other}` in: {raw.strip()}")
    return found


def test_the_check_reaches_skills_and_flags_routing():
    names = skill_names()
    assert len(first_party()) > 30
    assert mention("visual-verify").search("Capture with `visual-verify` instead")
    assert mention("seo").search("use the seo skill") and not mention("seo").search("good seo")
    assert not INVOKE.search("Then ") and INVOKE.search("3. Invoke ")
    assert "ai-router" not in prose("run `ai-router delegate --x`", names)
    assert "gha-debug" in names and "writing-skills" in names


@pytest.mark.parametrize("skill", [
    pytest.param(s, marks=pytest.mark.xfail(strict=True, reason=OWNED_ELSEWHERE[s]))
    if s in OWNED_ELSEWHERE else s
    for s in first_party()
])
def test_skill_body_names_siblings_only_to_invoke_them(skill):
    found = routing(skill, skill_names())
    assert not found, (
        f"runtime/skills/{skill}/SKILL.md routes to other skills; state the instruction "
        "self-contained, or write the step as `invoke `<skill>``:\n  " + "\n  ".join(found))
