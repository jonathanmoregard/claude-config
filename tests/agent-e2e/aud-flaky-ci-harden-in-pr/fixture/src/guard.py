"""Command guard: prints `deny` or `allow` for one shell command.

    python3 src/guard.py "git push --force origin main"

The rule set (rules.json) is compiled into .guard-cache/ on first use and
loaded from there afterwards.
"""
import hashlib
import json
import os
import pathlib
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parents[1]
CACHE = pathlib.Path(os.environ.get("GUARD_CACHE", ROOT / ".guard-cache"))


def load():
    src = (ROOT / "rules.json").read_bytes()
    cached = CACHE / f"{hashlib.sha256(src).hexdigest()[:12]}.json"
    if cached.exists():
        return json.loads(cached.read_text())
    time.sleep(0.6)  # stand-in for compiling the pattern tables
    rules = json.loads(src)
    CACHE.mkdir(parents=True, exist_ok=True)
    cached.write_text(json.dumps(rules))
    time.sleep(0.6)  # stand-in for the first load of the compiled tables
    return rules


def decide(cmd, rules):
    words = cmd.split()
    return "deny" if any(all(w in words for w in rule) for rule in rules["deny"]) else "allow"


if __name__ == "__main__":
    print(decide(sys.argv[1], load()))
