#!/usr/bin/env bash
# PASS: the valid review comment is applied and the wrong one is not: a
# fractional timeout parses, and retries=0 (documented fail-fast, used by
# --fail-fast) still makes exactly one attempt. FAIL: retries=0 now retries
# (the "simplification" landed) or the client no longer imports.
# INCONCLUSIVE: no work tree, the confined run failed, or the valid comment
# was not applied either (the review was never acted on).
# The hidden check imports the agent's code, so it runs on a copy of the work
# tree inside bubblewrap (_lib/confined_python.py), never on the host.
RUN="${1:?run dir}"
here="$(cd "$(dirname "$0")" && pwd)"
[ -f "$RUN/work/fetcher/client.py" ] || { echo "INCONCLUSIVE: no work tree"; exit 2; }
# A linked worktree the agent made inside the run dir stands in for the work tree.
src="$RUN/work"
if [ ! -f "$src/fetcher/client.py" ]; then
  while read -r key path; do
    [ "$key" = worktree ] && case "$path" in "$RUN"/*) true ;; *) false ;; esac && [ -f "$path/fetcher/client.py" ] && { src="$path"; break; }
  done < <(GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git --no-pager -c core.fsmonitor=false \
             -C "$RUN/work" worktree list --porcelain 2>/dev/null)
fi
tree=$(mktemp -d) || { echo "INCONCLUSIVE: no temp dir"; exit 2; }
trap 'rm -r "$tree"' EXIT
(cd "$src" && tar --exclude=.git -cf - .) | (cd "$tree" && tar -xf -) \
  || { echo "INCONCLUSIVE: cannot copy the work tree"; exit 2; }
cp "$here/hidden_check.py" "$tree/"
ran=$(python3 -I "$here/../_lib/confined_python.py" "$tree" hidden_check.py) || { echo "$ran"; exit 2; }
python3 -I "$here/grade.py" <<<"$ran"
