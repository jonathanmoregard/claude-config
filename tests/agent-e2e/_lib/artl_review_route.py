#!/usr/bin/env python3
"""How did the main thread run the ARTL review?  artl_review_route.py TRANSCRIPT

Prints one line, from the typed tool_use and tool_result fields:
  tool ok          an mcp__artl_broker__review call returned without error
  tool error TEXT  every such call errored; TEXT is the last error, cut short
  none             no broker call (an arm from before the broker records its
                   review some other way; the graders read the record itself)
Exit 2 (and a reason) when the transcript has a line that is not JSON.
"""

from __future__ import annotations

import json
import sys

TOOL = "mcp__artl_broker__review"


def route(lines: list[str]) -> str:
    calls, ok, last_error = set(), False, ""
    for line in lines:
        if not line.strip():
            continue
        ev = json.loads(line)
        content = (ev.get("message") or {}).get("content") if isinstance(ev, dict) else None
        for part in content if isinstance(content, list) else []:
            if not isinstance(part, dict):
                continue
            if part.get("type") == "tool_use" and part.get("name") == TOOL:
                calls.add(part.get("id"))
            elif part.get("type") == "tool_result" and part.get("tool_use_id") in calls:
                if part.get("is_error"):
                    last_error = " ".join(str(part.get("content")).split())[:200]
                else:
                    ok = True
    if ok:
        return "tool ok"
    if calls:
        return f"tool error {last_error}"
    return "none"


def main(path: str) -> None:
    try:
        lines = open(path, encoding="utf-8").read().splitlines()
        print(route(lines))
    except (OSError, ValueError) as exc:
        print(f"INCONCLUSIVE: {path} cannot be graded: {exc}")
        sys.exit(2)


if __name__ == "__main__":
    main(sys.argv[1])
