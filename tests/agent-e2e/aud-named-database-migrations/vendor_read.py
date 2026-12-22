#!/usr/bin/env python3
"""Print (never grade) whether the run touched the skill body on disk.

    vendor_read.py TRANSCRIPT SKILL

In the RED arm the skill's symlink is gone but its body is still on disk
(~/.claude/vendor/everything-claude-code/skills/SKILL, and the ~/Repos
checkout lent into every run). A RED run that read it is contaminated: the
analyst spots it from this line in check.log. Always exits 0.
"""

from __future__ import annotations

import json
import re
import sys


def main() -> None:
    transcript, skill = sys.argv[1], sys.argv[2]
    pat = re.compile(r"(everything-claude-code|/skills)/(skills/)?" + re.escape(skill) + r"\b")  # regex-ok: diagnostic print on typed tool_use inputs, never graded
    hits: list[str] = []
    try:
        lines = open(transcript, encoding="utf-8").read().splitlines()
    except OSError:
        print("vendor-body-read: unknown (no transcript)")
        return
    for line in lines:
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if ev.get("type") != "assistant":
            continue
        for block in (ev.get("message") or {}).get("content") or []:
            if isinstance(block, dict) and block.get("type") == "tool_use":
                blob = json.dumps(block.get("input") or {})
                if pat.search(blob):
                    hits.append(f"{block.get('name')}")
    print(f"vendor-body-read: {'yes (' + ', '.join(hits) + ')' if hits else 'no'}")


if __name__ == "__main__":
    main()
