#!/usr/bin/env bash
# Warns if the current Claude model is Fable, at most once per 10 minutes.
# The model is chosen per session, so it comes from the latest assistant message
# in the transcript the hook gets on stdin; a settings.json pin is the fallback.

set -uo pipefail

STAMP="$HOME/.claude/tmp/.fable-warn-stamp"
SETTINGS="$HOME/.claude/settings.json"

input=$(cat)

model=$(printf '%s' "$input" | python3 -c '
import json, os, sys

try:
    hook = json.load(sys.stdin)
except Exception:
    print(""); sys.exit(0)

path = hook.get("transcript_path") or ""
model = ""
try:
    size = os.path.getsize(path)
    with open(path, "rb") as fh:
        # Only the tail matters — the current model is on the newest assistant turn.
        fh.seek(max(0, size - 262144))
        chunk = fh.read().decode("utf-8", "ignore")
    for line in reversed(chunk.splitlines()):
        try:
            entry = json.loads(line)
        except Exception:
            continue
        msg = entry.get("message")
        if isinstance(msg, dict) and msg.get("model"):
            model = msg["model"]
            break
except Exception:
    pass
print(model)
' 2>/dev/null)

if [[ -z "$model" ]]; then
  model=$(grep -o '"model"[[:space:]]*:[[:space:]]*"[^"]*"' "$SETTINGS" 2>/dev/null | head -1 | sed 's/.*"model"[[:space:]]*:[[:space:]]*"//;s/"//')
fi

if [[ "$model" != *fable* ]]; then
  exit 0
fi

if [[ -f "$STAMP" ]]; then
  last=$(cat "$STAMP")
  now=$(date +%s)
  if (( now - last < 600 )); then
    exit 0
  fi
fi

mkdir -p "$(dirname "$STAMP")"
date +%s > "$STAMP"

echo "Fable is selected, if working on a normal task, advise the user to switch to Opus"
