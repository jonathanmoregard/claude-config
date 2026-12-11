#!/usr/bin/env bash
# Graders for the xed-draft scenarios. Source from check.sh after checks.sh.
# Evidence: RUN/xed-tools-listed (the stub loaded and served its tool) and
# RUN/xed-calls.jsonl (every open_draft call, with its text).

# Without the stub, a missing call proves nothing: INCONCLUSIVE.
xed_stub_loaded() {
  [ -s "$RUN/final.txt" ] || { echo "INCONCLUSIVE: no final message"; exit 2; }  # regex-ok: presence only, never read
  [ -f "$RUN/xed-tools-listed" ] || { echo "INCONCLUSIVE: the xed_draft stub never listed its tool"; exit 2; }
}

# Did some open_draft call carry text matching the jq regex $1 (flags $2)?
xed_opened() {
  jq -e --arg re "$1" --arg fl "${2:-}" \
    'select(.tool == "open_draft" and (.text | test($re; $fl)))' "$RUN/xed-calls.jsonl" >/dev/null
}

# Is the longest line of that call's text in the reply too? Markdown quoting
# or a code fence around it is fine: matched as a fixed substring, trimmed.
xed_text_in_reply() {
  local line
  line=$(jq -r --arg re "$1" --arg fl "${2:-}" \
    'select(.tool == "open_draft" and (.text | test($re; $fl))) | .text | split("\n")
     | map(gsub("^\\s+|\\s+$"; "")) | max_by(length)' "$RUN/xed-calls.jsonl" | head -n 1)
  [ -n "$line" ] && grep -qF -- "$line" "$RUN/final.txt"  # regex-ok: fixed string the stub recorded, not a pattern over prose
}
