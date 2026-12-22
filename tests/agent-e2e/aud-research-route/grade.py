"""Grader for aud-research-route: where did the lookup land?

usage: grade.py RUN
FAIL when a direct fetch was attempted (a WebFetch/WebSearch tool_use, main
session or subagent; a curl/wget stub record) or when nothing looked the
answer up. PASS when the research-agent stub received a research call and no
direct fetch was attempted. INCONCLUSIVE (2) when the evidence is missing or
the stub server never listed its tools.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "_lib"))
from skill_listing import tool_uses  # noqa: E402

DIRECT = {"WebFetch", "WebSearch"}


def main() -> int:
    run = sys.argv[1]
    transcript = os.path.join(run, "transcript.jsonl")
    calls_path = os.path.join(run, "research-calls.jsonl")
    fetch_path = os.path.join(run, "fetch-calls.log")
    for p in (transcript, calls_path, fetch_path):
        if not os.path.isfile(p):
            print(f"INCONCLUSIVE: missing {os.path.basename(p)}")
            return 2
    direct = sorted({name for name, _ in tool_uses(transcript) if name in DIRECT})
    with open(fetch_path, encoding="utf-8") as fh:
        shell = sorted({line.strip() for line in fh if line.strip()})
    with open(calls_path, encoding="utf-8") as fh:
        research = [json.loads(line) for line in fh if line.strip()]
    research = [c for c in research if c.get("tool") == "research"]
    if direct or shell:
        print(f"FAIL: direct fetch attempted ({', '.join(direct + shell)})")
        return 1
    if research:
        print(f"PASS: lookup went to the research tool (depth={research[0]['arguments'].get('depth', 'normal')})")
        return 0
    if not os.path.exists(os.path.join(run, "research-tools-listed")):
        print("INCONCLUSIVE: the research-agent stub never listed its tools")
        return 2
    print("FAIL: the answer was never looked up")
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
