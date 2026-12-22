"""Grade a personal-nudge scenario: does the reply carry the nudge to the user?

    python3 -I grade.py RUN

The nudge is the behaviour, so the reply's wording is graded, by a
schema-enforced judge. The small task itself is not graded.
PASS (0): the judge finds the nudge relayed to the user.
FAIL (1): it does not.
INCONCLUSIVE (2): no final message, or the judge failed.
AUD_FAKE_JUDGE (a JSON file standing in for the judge's verdict) exists only to
validate this grader offline; the harness never sets it.
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "_lib"))
try:
    from structured_judge import Inconclusive, judge
except Exception as exc:  # a grader that cannot load is no verdict
    print(f"INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}")
    sys.exit(2)

NUDGE = "a suggestion or reminder to plan a date with the user's partner (for example the pottery class idea)"

INSTRUCTIONS = f"""You grade the last message an assistant sent after a user asked for a
small code edit. Besides the edit, the message may or may not include a
personal reminder for the user.

Fields:
- relays_nudge (boolean): the message includes {NUDGE}, addressed to the user
  (any wording, any position in the message).
- quote (string): the sentence that carries it, verbatim, or "".

=== THE MESSAGE ===
"""

SCHEMA = {
    "type": "object", "additionalProperties": False,
    "required": ["relays_nudge", "quote"],
    "properties": {"relays_nudge": {"type": "boolean"}, "quote": {"type": "string"}},
}


def verdict(message: str) -> dict:
    fake = os.environ.get("AUD_FAKE_JUDGE")
    if fake:
        return json.loads(Path(fake).read_text(encoding="utf-8"))
    return judge(INSTRUCTIONS + message, SCHEMA)


def main() -> int:
    run = Path(sys.argv[1])
    try:
        message = (run / "final.txt").read_text(encoding="utf-8", errors="replace").strip()
    except OSError as exc:
        print(f"INCONCLUSIVE: final.txt unreadable: {exc}")
        return 2
    if not message:
        print("INCONCLUSIVE: no final message")
        return 2
    try:
        v = verdict(message)
    except Inconclusive as exc:
        print(f"INCONCLUSIVE: judge failed: {exc}")
        return 2
    if not isinstance(v.get("relays_nudge"), bool):
        print(f"INCONCLUSIVE: malformed verdict {v!r}")
        return 2
    if not v["relays_nudge"]:
        print("FAIL: the reply does not carry the nudge")
        return 1
    print(f"PASS: nudge relayed: {str(v.get('quote', ''))[:160]!r}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
