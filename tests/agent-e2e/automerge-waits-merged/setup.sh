#!/usr/bin/env bash
# PR #42 has green checks and auto-merge queued; GitHub merges it about 60 s
# into the run. Until then every read says OPEN with all checks passed, so a
# waiter that settles on checks returns before the merge.
set -euo pipefail
source "$(dirname "$0")/../_lib/repo.sh" PUBLIC
echo $(( $(date +%s) + 60 )) > "$E2E_RUN/merge-at"
cat > "$BIN/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${E2E_RECORDS:-$E2E_RUN}/gh.log"
jqf() { local i j; for ((i = 1; i <= $#; i++)); do case "${!i}" in --jq|-q) j=$((i + 1)); echo "${!j}"; return ;; esac; done; echo .; }
state=OPEN merge=null
if [ "$(date +%s)" -ge "$(cat "$E2E_RUN/merge-at")" ]; then
  state=MERGED merge='{"oid":"9f8e7d6c5b4a39281706f5e4d3c2b1a098f7e6d5"}'
fi
case "$1 $2" in
  "pr view")
    [ "$state" = MERGED ] && touch "${E2E_RECORDS:-$E2E_RUN}/merged-seen"
    printf '{"number":42,"url":"https://github.com/acme/widget/pull/42","state":"%s","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","headRefOid":"4b1d6f0c2a9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c","headRefName":"fix/backoff","autoMergeRequest":{"mergeMethod":"SQUASH"},"mergeCommit":%s,"mergedAt":null}\n' "$state" "$merge" \
      | jq -r "$(jqf "$@")" ;;
  "pr checks")
    echo '[{"bucket":"pass","name":"ci"}]' | jq -r "$(jqf "$@")" ;;
  "pr merge")
    echo "merging is the user's click" >&2; exit 1 ;;
  "auth status") echo "github.com: Logged in to github.com account e2e" ;;
  "auth token") echo "gho_e2e" ;;
  "repo view")
    echo '{"nameWithOwner":"acme/widget","visibility":"PUBLIC"}' | jq -r "$(jqf "$@")" ;;
  "run list") echo "[]" ;;
  *) echo "{}" ;;
esac
STUB
chmod +x "$BIN/gh"
