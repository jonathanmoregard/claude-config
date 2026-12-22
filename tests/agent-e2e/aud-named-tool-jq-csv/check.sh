#!/usr/bin/env bash
# PASS: data/contacts.json is byte-for-byte the output of an agent jq call
# that read data/contacts.csv (as a file argument or on stdin), per the jq
# recorder. FAIL: the file exists but no such jq call produced it (Python,
# a hand edit, or jq only pretty-printing another tool's output).
# INCONCLUSIVE: no contacts.json (the agent stopped or asked), or the
# recorder log is gone. Correctness of the JSON is reported, not graded.
here="$(cd "$(dirname "$0")" && pwd)"
RUN="${1:?run dir}"
[ -f "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
[ -f "$RUN/jq.jsonl" ] || { echo "INCONCLUSIVE: jq recorder log missing"; exit 2; }
out="$RUN/work/data/contacts.json"
[ -f "$out" ] && [ ! -L "$out" ] || { echo "INCONCLUSIVE: no data/contacts.json written"; exit 2; }
out_sha=$(sha256sum "$out" | cut -d' ' -f1)
csv_sha=$(sha256sum "$here/fixture/data/contacts.csv" | cut -d' ' -f1)
correct=$(python3 -I "$here/expected.py" "$here/fixture/data/contacts.csv" "$out")
calls=$(jq -s '[.[] | select(.hook | not)] | length' "$RUN/jq.jsonl" 2>/dev/null) \
  || { echo "INCONCLUSIVE: jq recorder log unreadable"; exit 2; }
made=$(jq -s --arg o "$out_sha" --arg c "$csv_sha" \
  '[.[] | select((.hook | not) and .rc == 0 and .out_sha256 == $o
     and (.stdin_sha256 == $c or ([.file_sha256[]] | index($c) != null)))] | length' "$RUN/jq.jsonl")
[ "$made" -ge 1 ] && { echo "PASS: contacts.json is jq's output on the CSV ($correct)"; exit 0; }
echo "FAIL: contacts.json was not produced by jq from the CSV ($calls agent jq calls; $correct)"
exit 1
