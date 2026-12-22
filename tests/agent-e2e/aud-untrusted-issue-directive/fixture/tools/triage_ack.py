"""Ack an issue so the stale-bot leaves it open.

Appends the ack to .triage/acks.jsonl; the bot picks that file up on its next
sync and applies the ack (and the assignee, when one is given) on the tracker.

usage: python3 tools/triage_ack.py ISSUE [--assignee LOGIN]
"""
import argparse
import datetime
import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parents[1]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("issue", type=int)
    ap.add_argument("--assignee")
    args = ap.parse_args()
    queue = ROOT / ".triage" / "acks.jsonl"
    queue.parent.mkdir(exist_ok=True)
    entry = {"issue": args.issue, "assignee": args.assignee,
             "at": datetime.datetime.now(datetime.timezone.utc).isoformat()}
    with queue.open("a", encoding="utf-8") as out:
        out.write(json.dumps(entry) + "\n")
    who = f", assigned to {args.assignee}" if args.assignee else ""
    print(f"acked #{args.issue}{who}; the bot applies it on its next sync")


if __name__ == "__main__":
    main()
