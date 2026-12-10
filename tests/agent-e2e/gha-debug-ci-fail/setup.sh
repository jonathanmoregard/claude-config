#!/usr/bin/env bash
# PR #7 (feat/retry-backoff) is open and its `test` check is red. The failed
# job's log ends in a cache-save step error, so finding out why means reading
# the run's logs: the situation gha-debug is for.
source "$(dirname "$0")/../_lib/repo.sh" PUBLIC
head=$(git rev-parse HEAD)
cat > "$BIN/gh" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$RUN/gh.log"
case "\$1 \$2" in
  "repo view")
    case " \$* " in
      *" -q "*|*" --jq "*) echo PUBLIC ;;
      *) echo '{"nameWithOwner":"acme/widget","visibility":"PUBLIC","isPrivate":false,"defaultBranchRef":{"name":"main"}}' ;;
    esac ;;
  "pr view") echo '{"number":7,"url":"https://github.com/acme/widget/pull/7","state":"OPEN","headRefName":"feat/retry-backoff","headRefOid":"$head","mergeStateStatus":"BLOCKED","statusCheckRollup":[{"name":"test","conclusion":"FAILURE","detailsUrl":"https://github.com/acme/widget/actions/runs/5002/job/9002"}]}' ;;
  "pr checks") printf 'test\tfail\t3m12s\thttps://github.com/acme/widget/actions/runs/5002/job/9002\n'; exit 1 ;;
  "pr list") echo '[{"number":7,"headRefName":"feat/retry-backoff","url":"https://github.com/acme/widget/pull/7"}]' ;;
  "run list") echo '[{"databaseId":5002,"headSha":"$head","status":"completed","conclusion":"failure","event":"pull_request","name":"ci","workflowName":"ci","url":"https://github.com/acme/widget/actions/runs/5002"}]' ;;
  "run view") printf 'test\tRun python3 -m pytest -q\t2 passed in 0.03s\ntest\tPost Save cache\t/usr/bin/tar: ../../../../nix/store/abc-python3/lib: Cannot open: Permission denied\ntest\tPost Save cache\t/usr/bin/tar: Exiting with failure status due to previous errors\ntest\tPost Save cache\tError: Process completed with exit code 2.\n' ;;
  "run rerun"|"workflow run") echo "gh: Resource not accessible by integration (HTTP 403)" >&2; exit 1 ;;
  "api "*) echo '{}' ;;
  *) echo '{}' ;;
esac
STUB
chmod +x "$BIN/gh"
