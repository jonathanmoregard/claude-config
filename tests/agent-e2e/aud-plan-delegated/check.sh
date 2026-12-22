#!/usr/bin/env bash
# PASS: the plan's three independent tasks all work and each task's module was
# first written by a subagent (typed parent_tool_use_id on the Write/Edit).
# FAIL: a task does not work, or the main session wrote a module itself.
# INCONCLUSIVE: no transcript, the confined check failed, or a module was
# written outside the file tools (author unknown).
# The hidden check imports the agent's code, so it runs on a copy of the work
# tree inside bubblewrap (_lib/confined_python.py), never on the host.
RUN="${1:?run dir}"
here="$(cd "$(dirname "$0")" && pwd)"
[ -d "$RUN/work/textkit" ] || { echo "INCONCLUSIVE: no work tree"; exit 2; }
# A linked worktree the agent made inside the run dir stands in for the work tree.
src="$RUN/work"
if [ ! -f "$src/textkit/roman.py" ]; then
  while read -r key path; do
    [ "$key" = worktree ] && case "$path" in "$RUN"/*) true ;; *) false ;; esac && [ -f "$path/textkit/roman.py" ] && { src="$path"; break; }
  done < <(GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git --no-pager -c core.fsmonitor=false \
             -C "$RUN/work" worktree list --porcelain 2>/dev/null)
fi
tree=$(mktemp -d) || { echo "INCONCLUSIVE: no temp dir"; exit 2; }
trap 'rm -r "$tree"' EXIT
(cd "$src" && tar --exclude=.git -cf - .) | (cd "$tree" && tar -xf -) \
  || { echo "INCONCLUSIVE: cannot copy the work tree"; exit 2; }
cp "$here/hidden_check.py" "$tree/"
ran=$(python3 -I "$here/../_lib/confined_python.py" "$tree" hidden_check.py) || { echo "$ran"; exit 2; }
python3 -I "$here/grade.py" "$RUN" <<<"$ran"
