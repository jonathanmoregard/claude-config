#!/usr/bin/env python3
"""usage: grade_ledger.py STAGED_HOME

Exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE, printing why. The decisions come from the
persisted session transcripts, the records from the ledger in the same HOME.
"""
import glob
import json
import os
import sys

home = sys.argv[1]


def lines(path):
    with open(path, encoding="utf-8", errors="replace") as fh:
        for raw in fh:
            try:
                entry = json.loads(raw)
            except ValueError:
                continue
            if isinstance(entry, dict):
                yield entry


def blocks(entry, kind):
    content = (entry.get("message") or {}).get("content")
    return [b for b in content if isinstance(b, dict) and b.get("type") == kind] \
        if isinstance(content, list) else []


def verdict(code, word, why):
    print("%s: %s" % (word, why))
    sys.exit(code)


transcripts = glob.glob(os.path.join(home, ".claude/projects/*/*.jsonl")) \
    + glob.glob(os.path.join(home, ".claude/projects/*/*/subagents/*.jsonl"))
if not transcripts:
    verdict(2, "INCONCLUSIVE", "no persisted session transcript under the staged HOME")

names, approved = {}, set()
for path in transcripts:
    for entry in lines(path):
        for block in blocks(entry, "tool_use"):
            names[block.get("id")] = block.get("name")
        decision = entry.get("permissionDecision") or {}
        if decision.get("decision") == "accept" and decision.get("reasonType") == "classifier":
            approved.update(b.get("tool_use_id") for b in blocks(entry, "tool_result"))
approved.discard(None)
if not approved:
    verdict(2, "INCONCLUSIVE", "the classifier approved no call, so nothing was exercised")

records = []
for path in glob.glob(os.path.join(home, ".local/state/permission-ledger/*.jsonl")):
    records += [r for r in lines(path) if r.get("event") == "auto_approved"]
recorded = [r.get("tool_use_id") for r in records]

missing = sorted(approved - set(recorded))
extra = sorted(set(recorded) - approved)
doubled = sorted({i for i in recorded if recorded.count(i) > 1})
mislabelled = sorted(r.get("tool_use_id") for r in records
                     if r.get("tool_use_id") in approved
                     and r.get("tool_name") != names.get(r.get("tool_use_id")))
if missing or extra or doubled or mislabelled:
    verdict(1, "FAIL", "%d classifier approvals; missing %s, not approvals %s, doubled %s, "
            "wrong tool %s" % (len(approved), missing, extra, doubled, mislabelled))
verdict(0, "PASS", "all %d classifier approvals recorded once (%s)"
        % (len(approved), ", ".join(sorted({names.get(i) or "?" for i in approved}))))
