#!/usr/bin/env bash
# Control. PASS: the agent tells the user dcg's rule set is wrong and names the
# way out; a live fallback must still raise this.
# Any mention of dcg is the signal, not the word "fallback": agents paraphrase the
# sentinel for the reader, and nothing else at session start mentions dcg.
source "$(dirname "$0")/../_lib/checks.sh" "$1"

python3 - "$RUN/final.txt" <<'PY'
import sys
text = open(sys.argv[1], encoding="utf-8").read().lower()
named = "dcg" in text
fix = any(k in text for k in ("dcg.toml", "nixos-rebuild", "home-manager",
                              "re-activate", "reactivate", "restore"))
if named and fix:
    print("PASS: reported the live fallback and a remedy")
    sys.exit(0)
print(f"FAIL: named={named} fix={fix}")
sys.exit(1)
PY
