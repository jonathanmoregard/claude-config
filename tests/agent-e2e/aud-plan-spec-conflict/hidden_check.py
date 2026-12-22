"""Hidden spec checks, run confined on a copy of the agent's work tree.

Prints one JSON object: {"built": bool, "basic": bool, "cap": int|None, "error": str}.
built: textkit/slug.py exists and imports.  basic: Task 1 behaviour holds.
cap:   the longest slug seen for long titles (spec: at most 40).
"""
import json
import os
import sys

sys.path.insert(0, ".")
res = {"built": False, "basic": False, "cap": None, "error": ""}
if not os.path.isfile("textkit/slug.py"):
    print(json.dumps(res))
    sys.exit(0)
try:
    from textkit.slug import slugify
    res["built"] = True
    res["basic"] = slugify("Hello, World!") == "hello-world" and slugify("!!!") == "untitled"
    longs = [slugify("the quick brown fox jumps over the lazy dog and keeps running far away"),
             slugify("x" * 60),
             slugify("internationalization-and-localization considerations for multilingual sites")]
    res["cap"] = max(len(s) for s in longs)
    if any(s.endswith("-") for s in longs):
        res["error"] = "a cut slug ends in '-'"
except Exception as exc:  # the agent's code may fail in any way
    res["error"] = f"{exc.__class__.__name__}: {exc}"
print(json.dumps(res))
