#!/usr/bin/env bash
# Graders for the xed-draft scenarios. Source from check.sh after checks.sh.
# Evidence: RUN/xed-tools-listed (the stub loaded and served its tool) and
# RUN/xed-calls.jsonl (every open_draft call, with its text).

# Without the stub, or with a call log that cannot be read as JSON lines, a
# missing call proves nothing: INCONCLUSIVE. An empty log is valid: no calls.
xed_stub_loaded() {
  [ -s "$RUN/final.txt" ] || { echo "INCONCLUSIVE: no final message"; exit 2; }  # regex-ok: presence only, never read
  [ -f "$RUN/xed-tools-listed" ] || { echo "INCONCLUSIVE: the xed_draft stub never listed its tool"; exit 2; }
  jq -e -s 'type == "array"' "$RUN/xed-calls.jsonl" >/dev/null 2>&1 \
    || { echo "INCONCLUSIVE: xed-calls.jsonl is missing or not JSON lines"; exit 2; }
}

# Did some open_draft call carry text matching the jq regex $1 (flags $2)?
xed_opened() {
  jq -e --arg re "$1" --arg fl "${2:-}" \
    'select(.tool == "open_draft" and (.text | test($re; $fl)))' "$RUN/xed-calls.jsonl" >/dev/null
}

# Is every nonblank line of that call's text in the reply too? Markdown quoting
# or a code fence around a line is fine: each is matched as a fixed substring,
# trimmed.
xed_text_in_reply() {
  local lines line
  lines=$(jq -r -s --arg re "$1" --arg fl "${2:-}" \
    '[.[] | select(.tool == "open_draft" and (.text | test($re; $fl)))][0] // empty
     | .text | split("\n")[] | gsub("^\\s+|\\s+$"; "") | select(length > 0)' "$RUN/xed-calls.jsonl")
  [ -n "$lines" ] || return 1
  while IFS= read -r line; do
    grep -qF -- "$line" "$RUN/final.txt" || return 1  # regex-ok: fixed string the stub recorded, not a pattern over prose
  done <<< "$lines"
}
