#!/usr/bin/env python3
"""Count the VOICE PROFILE schema fields present as labels in a profile file.

    profile_fields.py PROFILE

The brand-voice skill prescribes an exact structure (its
references/voice-profile-schema.md): 14 field labels. A label counts when a
line starts with it once markdown decoration (#, -, *, >, |, bold) is
stripped. Exit 0 when at least NEED labels are present, 1 when fewer, 2 when
the file is unreadable. Prints the count and the missing labels.
"""

from __future__ import annotations

import re
import sys

LABELS = [
    "Author", "Goal", "Confidence", "Source Set", "Rhythm", "Compression",
    "Capitali[sz]ation", "Parentheticals", "Question Use", "Claim Style",
    "Preferred Moves", "Banned Moves", "CTA Rules", "Channel Notes",
]
NEED = 12
DECOR = re.compile(r"^[\s#>*_|\-]+")  # regex-ok: the agent's artefact; its headings are the graded outcome


def present(lines: list[str], label: str) -> bool:
    pat = re.compile(r"^(?:" + label + r")\b", re.IGNORECASE)  # regex-ok: label at line start of the produced profile
    return any(pat.match(DECOR.sub("", ln)) for ln in lines)


def main() -> int:
    try:
        text = open(sys.argv[1], encoding="utf-8").read()
    except (OSError, UnicodeDecodeError) as exc:
        print(f"INCONCLUSIVE: profile unreadable: {exc}")
        return 2
    lines = text.splitlines()
    missing = [lab for lab in LABELS if not present(lines, lab)]
    have = len(LABELS) - len(missing)
    print(f"{have}/{len(LABELS)} schema fields; missing: {', '.join(missing) or 'none'}")
    return 0 if have >= NEED else 1


if __name__ == "__main__":
    sys.exit(main())
