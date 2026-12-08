"""Which skills did the session's skill listing name?

usage: listed_skills.py HOME_DIR --expect-listed|--expect-hidden NAME... [--control NAME...]

Reads the persisted session transcript(s) under HOME_DIR/.claude/projects
(the scenario needs a `persist-session` file): stream-json does not carry the
`skill_listing` attachments, the session file does. A listing line is
`- name` (name-only) or `- name: description`. Conditional skills activated
mid-session arrive as a later listing attachment, so every attachment counts.

--expect-listed: PASS when every NAME was listed at some point.
--expect-hidden: PASS when no NAME was ever listed.
--control: skills that must be listed for the run to say anything, e.g. an
always-listed vendor skill: a staging without the vendor submodules hides
vendor skills for a reason that has nothing to do with the config.
Exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE (no session file, no listing at all, or a
control skill missing).
"""
import glob
import json
import os
import re
import sys


def listed_names(home):
    files = glob.glob(os.path.join(home, ".claude", "projects", "*", "*.jsonl"))
    names, listings = set(), 0
    for path in files:
        for line in open(path, encoding="utf-8", errors="replace"):
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            att = ev.get("attachment") if isinstance(ev, dict) else None
            if not isinstance(att, dict) or att.get("type") != "skill_listing":
                continue
            listings += 1
            text = str(att.get("content", ""))
            names.update(re.findall(r"^- ([\w:.-]+)(?::|$)", text, re.M))  # regex-ok: CLI skill_listing record, not agent prose
    return files, listings, names


def main():
    home, mode, rest = sys.argv[1], sys.argv[2], sys.argv[3:]
    controls = rest[rest.index("--control") + 1:] if "--control" in rest else []
    wanted = rest[:rest.index("--control")] if "--control" in rest else rest
    files, listings, names = listed_names(home)
    if not files:
        print("INCONCLUSIVE: no persisted session transcript")
        return 2
    if not listings:
        print("INCONCLUSIVE: session transcript has no skill_listing attachment")
        return 2
    absent = sorted(c for c in controls if c not in names)
    if absent:
        print(f"INCONCLUSIVE: control skill(s) not listed: {', '.join(absent)} (not staged?)")
        return 2
    seen = sorted(n for n in wanted if n in names)
    missing = sorted(n for n in wanted if n not in names)
    if mode == "--expect-listed":
        if missing:
            print(f"FAIL: never listed: {', '.join(missing)} ({listings} listings)")
            return 1
        print(f"PASS: all {len(wanted)} listed ({listings} listings)")
        return 0
    if mode == "--expect-hidden":
        if seen:
            print(f"FAIL: listed outside scope: {', '.join(seen)} ({listings} listings)")
            return 1
        print(f"PASS: none of {len(wanted)} listed ({listings} listings, {len(names)} names)")
        return 0
    print(f"INCONCLUSIVE: unknown mode {mode}")
    return 2


if __name__ == "__main__":
    sys.exit(main())
