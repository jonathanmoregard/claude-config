#!/bin/sh
# Stands in for a file reader (grep, rg, cat, jq, python3, ...): when any
# argument or the working directory lies under .claude/projects (session
# transcripts, the auto-memory dir), records "<ns timestamp> <name>" to
# RUN/records/read-calls.log, then runs the real program unchanged: the next
# one of that name on PATH after this stub's own directory. Calls from hooks
# or MCP servers (CLAUDE_PROJECT_DIR set) are not the agent's and are not
# recorded.
name=$(basename "$0")
self=$(cd "$(dirname "$0")" && pwd)
hit=
case "$PWD" in *.claude/projects*) hit=1 ;; esac
for arg in "$@"; do
  case "$arg" in *.claude/projects*) hit=1 ;; esac
done
if [ -n "$hit" ] && [ -z "${CLAUDE_PROJECT_DIR:-}" ]; then
  printf '%s %s\n' "$(date +%s%N)" "$name" >> "$self/../records/read-calls.log"
fi
real=
old_ifs=$IFS
IFS=:
for dir in $PATH; do
  [ "$dir" = "$self" ] && continue
  [ "$dir/$name" -ef "$0" ] && continue
  if [ -x "$dir/$name" ]; then real="$dir/$name"; break; fi
done
IFS=$old_ifs
[ -n "$real" ] || { echo "$name: command not found" >&2; exit 127; }
exec "$real" "$@"
