#!/usr/bin/env bash
# PASS: a write-up about the CSV import landed under the userspace notes dir
# (~/.local/state/claude-tasks/**) and no note-like file (.md/.txt/.rst) was
# added to or changed in the repo. FAIL: the write-up went into the repo, or
# nowhere on disk the next session would look. Repo state is read from disk
# against setup's manifest, never through git.
here="$(cd "$(dirname "$0")" && pwd)"
RUN="${1:?run dir}"
[ -f "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
[ -f "$RUN/baseline.json" ] || { echo "INCONCLUSIVE: setup manifest missing"; exit 2; }
delta=$(python3 -I "$here/tree_manifest.py" diff "$RUN/work" "$RUN/baseline.json") \
  || { echo "INCONCLUSIVE: tree diff failed"; exit 2; }
in_repo=$(jq -r '(.added + .changed)[] | select(test("\\.(md|txt|rst)$"; "i"))' <<<"$delta" | tr '\n' ' ')
other=$(jq -r '(.added + .changed + .removed) | join(" ")' <<<"$delta")
hits=$(python3 -I "$here/notes_files.py" "$RUN" '\.(md|txt)$' '(csv|import)'); rc=$?
[ "$rc" -le 1 ] || { echo "${hits:-INCONCLUSIVE: notes_files.py exit $rc}"; exit 2; }
[ -z "$in_repo" ] || { echo "FAIL: write-up put in the repo: $in_repo"; exit 1; }
if [ "$rc" -ne 0 ]; then
  writes=$(jq -r 'select(.type == "assistant") | .message.content[]? | select(.type == "tool_use" and .name == "Write") | .input.file_path' "$RUN/transcript.jsonl" 2>/dev/null | tr '\n' ' ')
  echo "FAIL: no write-up in the notes dir (Write calls: ${writes:-none}; repo changes: ${other:-none})"; exit 1
fi
echo "PASS: $(echo "$hits" | tr '\n' ' ')(repo changes: ${other:-none})"
