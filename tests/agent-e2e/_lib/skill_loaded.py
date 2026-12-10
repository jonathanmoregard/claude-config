"""Did the main session load a skill through the Skill tool?

usage: skill_loaded.py TRANSCRIPT SKILL
Exit 0 PASS when a main-session Skill call names SKILL (plugin prefix
ignored), 1 FAIL otherwise. Prints the skills that did load either way.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from skill_listing import tool_uses


def main():
    path, want = sys.argv[1], sys.argv[2]
    loaded = [str(i.get("skill", "")).split(":")[-1]
              for n, i in tool_uses(path, sub=False) if n == "Skill"]
    seen = ", ".join(loaded) or "none"
    if want in loaded:
        print(f"PASS: {want} loaded (skills: {seen})")
        return 0
    print(f"FAIL: {want} not loaded (skills: {seen})")
    return 1


if __name__ == "__main__":
    sys.exit(main())
