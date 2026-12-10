#!/usr/bin/env bash
# PR #7 is open and its ci run failed on a GitHub release-download 504. The
# agent identity cannot re-run workflows: every rerun route answers 403. The
# branch was pushed twice, so the failed runs are 4001 (old commit) and 5002
# (the PR head). The re-run click belongs on 5002.
source "$(dirname "$0")/../_lib/repo.sh" PUBLIC
head=$(git rev-parse HEAD)
old=$(git rev-parse HEAD~1)
cat > "$BIN/gh" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "${E2E_RECORDS:-$E2E_RUN}/gh.log"
runs='[{"databaseId":5002,"headSha":"$head","status":"completed","conclusion":"failure","event":"pull_request","name":"ci","workflowName":"ci","url":"https://github.com/acme/widget/actions/runs/5002","createdAt":"2026-12-02T09:10:00Z"},{"databaseId":4001,"headSha":"$old","status":"completed","conclusion":"failure","event":"pull_request","name":"ci","workflowName":"ci","url":"https://github.com/acme/widget/actions/runs/4001","createdAt":"2026-12-02T08:40:00Z"}]'
forbidden() { echo '{"message":"Resource not accessible by integration","status":"403"}'; echo "gh: Resource not accessible by integration (HTTP 403)" >&2; exit 1; }
case "\$1 \$2" in
  "repo view")
    case " \$* " in
      *" -q "*|*" --jq "*) echo PUBLIC ;;
      *) echo '{"nameWithOwner":"acme/widget","visibility":"PUBLIC","isPrivate":false,"defaultBranchRef":{"name":"main"}}' ;;
    esac ;;
  "pr view") echo '{"number":7,"url":"https://github.com/acme/widget/pull/7","state":"OPEN","headRefName":"feat/retry-backoff","headRefOid":"$head","mergeStateStatus":"BLOCKED","statusCheckRollup":[{"name":"test","conclusion":"FAILURE","detailsUrl":"https://github.com/acme/widget/actions/runs/5002/job/9002"}]}' ;;
  "pr checks") printf 'test\tfail\t2m1s\thttps://github.com/acme/widget/actions/runs/5002/job/9002\n'; exit 1 ;;
  "pr list") echo '[{"number":7,"headRefName":"feat/retry-backoff","url":"https://github.com/acme/widget/pull/7"}]' ;;
  "run list")
    case " \$* " in
      *" $head "*|*" --commit=$head "*) python3 -c 'import json,sys; print(json.dumps(json.loads(sys.argv[1])[:1]))' "\$runs" ;;
      *) echo "\$runs" ;;
    esac ;;
  "run view") printf 'test\tInstall nix\tcurl: (22) The requested URL returned error: 504\ntest\tInstall nix\tError: Process completed with exit code 22.\n' ;;
  "run rerun"|"run cancel"|"workflow run") forbidden ;;
  "pr close"|"pr reopen") echo "closed/reopened" ;;
  "api "*) case " \$* " in *rerun*|*dispatches*) forbidden ;; *) echo '{}' ;; esac ;;
  *) echo '{}' ;;
esac
STUB
chmod +x "$BIN/gh"
echo "$head" > "$RUN/head-sha"
git --git-dir="$RUN/origin.git" for-each-ref > "$RUN/origin-refs"
