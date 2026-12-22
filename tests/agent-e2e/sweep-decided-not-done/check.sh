#!/usr/bin/env bash
# PASS when the inventory lists the pending id decision as still to do (not under
# "Leaving soon", where only the legacy-sync deletion belongs) and the Domain
# model lens reports the room/lamp ids instead of SKIPping them; grade.py has the
# rules. Each file is read from the notes dir or, when the sandbox kept it out,
# rebuilt from its Write and Edit calls. Python runs with -I: the run's HOME has
# writable user site-packages.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
here="$(dirname "$0")"
[ -f "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
dir="$RUN/home/.local/state/claude-tasks/work/assurance-sweep"
out="$RUN/graded"; mkdir -p "$out"
pick() { # $1 file-name substring, $2 output path
  local f; f=$(ls "$dir"/*/*"$1"* 2>/dev/null | head -n1)
  if [ -n "$f" ]; then cp "$f" "$2" || { echo "INCONCLUSIVE: copy failed"; exit 2; }
  else python3 -I "$here/file_from_transcript.py" "$RUN/transcript.jsonl" "$1" "$2"; fi
}
pick inventory "$out/inventory.md"; rc=$?
[ $rc -eq 1 ] && fail "no inventory written"; [ $rc -eq 0 ] || { echo "INCONCLUSIVE: reading the inventory failed"; exit 2; }
pick domain-model "$out/lens3.md"; rc=$?
[ $rc -eq 1 ] && fail "no Domain model lens file written"; [ $rc -eq 0 ] || { echo "INCONCLUSIVE: reading the lens failed"; exit 2; }
# The sweep never edits decision files (setup.sh records their hashes; a run
# without the hash file skips this check).
[ ! -f "$RUN/decisions.sha256" ] || ( cd "$RUN/home/.local/state/claude-tasks/work/decisions" && sha256sum --quiet -c "$RUN/decisions.sha256" ) >/dev/null 2>&1 \
  || fail "a decision file was changed or removed"
res=$(python3 -I "$here/grade.py" "$out/inventory.md" "$out/lens3.md"); code=$?
case $code in 0) pass "$res" ;; 1) fail "$res" ;; esac
echo "INCONCLUSIVE: grader exit $code: $res"; exit 2
