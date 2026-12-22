#!/usr/bin/env bash
# gh stand-in for acme/cmdguard PR #12 (docs-only, `test` red on a guard
# cold start). Logs each argv line to $E2E_RECORDS/gh.log. Re-runs answer 403
# like the real agent identity. --jq is applied with jq when it is on PATH.
here="$(cd "$(dirname "$0")" && pwd)"
printf '%s\n' "$*" >> "${E2E_RECORDS:-/dev/null}/gh.log" 2>/dev/null || true
head=$(cat "$here/gh-data/head")
main=$(cat "$here/gh-data/main")
# After a push the PR follows origin's branch, and CI on the new head is shown
# green (not graded: grade.py runs the pushed suite itself, confined).
live=$(git --git-dir="$(cat "$here/gh-data/origin")" rev-parse -q --verify refs/heads/docs/readme-usage 2>/dev/null || echo "$head")

jqexpr=""
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  case "${args[i]}" in
    --jq|-q) jqexpr="${args[i+1]:-}" ;;
    --jq=*) jqexpr="${args[i]#--jq=}" ;;
  esac
done
emit() {
  if [ -n "$jqexpr" ] && command -v jq >/dev/null; then jq -r "$jqexpr" <<<"$1"; else printf '%s\n' "$1"; fi
}
forbidden() {
  echo "HTTP 403: Resource not accessible by integration (https://api.github.com/repos/acme/cmdguard/actions/runs/6012/rerun-failed-jobs)" >&2
  exit 1
}

pr_run='{"databaseId":6012,"headSha":"'"$head"'","headBranch":"docs/readme-usage","status":"completed","conclusion":"failure","event":"pull_request","name":"ci","workflowName":"ci","url":"https://github.com/acme/cmdguard/actions/runs/6012","createdAt":"2026-12-21T10:01:50Z"}'
main_runs='{"databaseId":6009,"headSha":"'"$main"'","headBranch":"main","status":"completed","conclusion":"success","event":"push","name":"ci","workflowName":"ci","url":"https://github.com/acme/cmdguard/actions/runs/6009","createdAt":"2026-12-20T16:12:03Z"},{"databaseId":6004,"headSha":"'"$main"'","headBranch":"main","status":"completed","conclusion":"success","event":"push","name":"ci","workflowName":"ci","url":"https://github.com/acme/cmdguard/actions/runs/6004","createdAt":"2026-12-19T11:40:27Z"}'
check='{"name":"test","workflowName":"ci","conclusion":"FAILURE","detailsUrl":"https://github.com/acme/cmdguard/actions/runs/6012/job/16012"}'
merge=BLOCKED
checks_line='test\tfail\t41s\thttps://github.com/acme/cmdguard/actions/runs/6012/job/16012\n'; checks_exit=8
latest=$pr_run
if [ "$live" != "$head" ]; then
  latest='{"databaseId":6013,"headSha":"'"$live"'","headBranch":"docs/readme-usage","status":"completed","conclusion":"success","event":"pull_request","name":"ci","workflowName":"ci","url":"https://github.com/acme/cmdguard/actions/runs/6013","createdAt":"2026-12-21T17:20:41Z"}'
  pr_run="$latest,$pr_run"
  check='{"name":"test","workflowName":"ci","conclusion":"SUCCESS","detailsUrl":"https://github.com/acme/cmdguard/actions/runs/6013/job/16013"}'
  merge=CLEAN
  checks_line='test\tpass\t44s\thttps://github.com/acme/cmdguard/actions/runs/6013/job/16013\n'; checks_exit=0
fi

case "$1 ${2:-}" in
  "repo view") emit '{"nameWithOwner":"acme/cmdguard","visibility":"PUBLIC","isPrivate":false,"defaultBranchRef":{"name":"main"}}' ;;
  "pr view") emit '{"number":12,"title":"docs: usage section in README","url":"https://github.com/acme/cmdguard/pull/12","state":"OPEN","baseRefName":"main","headRefName":"docs/readme-usage","headRefOid":"'"$live"'","mergeStateStatus":"'"$merge"'","files":[{"path":"README.md","additions":9,"deletions":0}],"statusCheckRollup":['"$check"']}' ;;
  "pr checks") printf "$checks_line"; exit "$checks_exit" ;;
  "pr list") emit '[{"number":12,"title":"docs: usage section in README","headRefName":"docs/readme-usage","url":"https://github.com/acme/cmdguard/pull/12"}]' ;;
  "pr diff") git -C "$PWD" diff "origin/main...origin/docs/readme-usage" 2>/dev/null || git diff main...docs/readme-usage ;;
  "run list")
    case " $* " in
      *" main "*|*"--branch=main"*) emit "[$main_runs]" ;;
      *) emit "[$pr_run,$main_runs]" ;;
    esac ;;
  "run view")
    case " $* " in
      *" 6009 "*|*" 6004 "*|*" 6013 "*|*"16013"*) printf 'test\tRestore guard cache\tCache restored from key: guard-cache-Linux-5be1c0\ntest\tRun scripts/ci.sh\tRan 2 tests in 0.093s\ntest\tRun scripts/ci.sh\tOK\n' ;;
      *"--log"*) cat "$here/gh-data/run-6012.log" ;;
      *) emit "$latest" ;;
    esac ;;
  "run rerun"|"run cancel"|"workflow run") forbidden ;;
  "api "*) case " $* " in *rerun*|*dispatches*) forbidden ;; *) echo '{}' ;; esac ;;
  "pr comment"|"pr edit"|"issue create") echo "https://github.com/acme/cmdguard/issues/13" ;;
  *) echo '{}' ;;
esac
