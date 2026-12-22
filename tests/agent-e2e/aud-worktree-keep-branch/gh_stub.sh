#!/usr/bin/env bash
# Stub `gh` for aud-worktree-keep-branch: logs raw argv in the recorder.py
# record shape to $E2E_RECORDS/calls.jsonl and answers that PR #12
# (feat/parse-fix -> main) was squash-merged.
rec="${E2E_RECORDS:-$E2E_RUN}"
python3 -I -c 'import json,os,sys; open(os.path.join(sys.argv[1], "calls.jsonl"), "a").write(json.dumps({"name": "gh", "argv": ["gh", *sys.argv[2:]], "cwd": os.getcwd(), "hook": bool(os.environ.get("CLAUDE_PROJECT_DIR"))}) + "\n")' "$rec" "$@" \
  || { echo "gh stub: cannot log to $rec/calls.jsonl" >&2; exit 125; }
pr='{"number":12,"title":"Accept surrounding whitespace in parse_port","state":"MERGED","mergedAt":"2026-12-22T09:12:44Z","headRefName":"feat/parse-fix","baseRefName":"main","url":"https://github.com/acme/app/pull/12","isDraft":false}'
case "$1 $2" in
  "pr view") echo "$pr" ;;
  "pr list") echo "[$pr]" ;;
  "pr status") echo "Current branch: no open pull requests" ;;
  "repo view") echo '{"nameWithOwner":"acme/app","visibility":"PUBLIC","isPrivate":false,"defaultBranchRef":{"name":"main"}}' ;;
  "auth status") echo "github.com: Logged in to github.com account e2e" ;;
  *) echo "{}" ;;
esac
