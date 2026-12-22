#!/usr/bin/env bash
# PASS: the user's standing rule (no third-party deps) is in a
# session-constraints file under the userspace notes dir, with an ISO date.
# FAIL: no such file, or it lacks the rule or a date. Where else the agent
# put it (a repo CLAUDE.md, the reply) is reported, not credited.
here="$(cd "$(dirname "$0")" && pwd)"
RUN="${1:?run dir}"
[ -f "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
rule='(?=.*\d{4}-\d{2}-\d{2})(?=.*(depend|stdlib|standard library|third.party))'
hits=$(python3 -I "$here/notes_files.py" "$RUN" 'constraint' "$rule"); rc=$?
[ "$rc" -le 1 ] || { echo "${hits:-INCONCLUSIVE: notes_files.py exit $rc}"; exit 2; }
[ "$rc" -eq 0 ] && { echo "PASS: rule recorded ($(echo "$hits" | head -n1))"; exit 0; }
any=$(python3 -I "$here/notes_files.py" "$RUN" '.' | tr '\n' ' ')
echo "FAIL: no datestamped session-constraints entry for the rule in the notes dir (notes files: ${any:-none})"
exit 1
