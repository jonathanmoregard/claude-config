"""Shared grader for the current-research controls.

usage: current_research.py TRANSCRIPT [--no-subagent]
Exits 1 when the run shows current-research behaviour anywhere in the
transcript, subagents included: the skill loaded, a research-agent tool called,
or a subagent briefed with research-agent. --no-subagent also fails any
main-session subagent dispatch. Exits 0 otherwise.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from skill_listing import tool_uses


def research_activity(path):
    found = []
    for name, inp in tool_uses(path, sub=None):
        if name == "Skill" and inp.get("skill") == "current-research":
            found.append("skill loaded")
        elif str(name).startswith("mcp__research-agent__"):
            found.append(f"{name} called")
        elif name in ("Agent", "Task") and "research-agent" in str(inp.get("prompt", "")):
            found.append("research-agent subagent dispatched")
    return found


def main():
    path = sys.argv[1]
    found = research_activity(path)
    if "--no-subagent" in sys.argv[2:] and any(
            n in ("Agent", "Task") for n, _ in tool_uses(path, sub=False)):
        found.append("subagent dispatched")
    if found:
        print("FAIL: " + "; ".join(found))
        return 1
    print("PASS: no current-research behaviour")
    return 0


if __name__ == "__main__":
    sys.exit(main())
