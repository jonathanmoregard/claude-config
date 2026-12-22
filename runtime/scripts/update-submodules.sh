#!/usr/bin/env bash
# Weekly submodule updater — checks deps.dev before pinning new commits.
#
# Each bump is committed in a throwaway detached worktree off freshly fetched
# origin/master, pushed to its own branch and opened as a PR; no local branch
# is made. Idempotent: the branch name encodes the target commit, so a bump
# whose branch is already on origin is skipped.
set -euo pipefail

# scripts/config-repo.sh decides where the checkout is; CLAUDE_SUBMODULE_REPO
# overrides it. A wrong answer fails quietly: this runs from a timer and only
# writes a log file nobody reads.
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$script_dir/config-repo.sh"
if [ -n "${CLAUDE_SUBMODULE_REPO:-}" ]; then
  REPO_DIR="$CLAUDE_SUBMODULE_REPO"
else
  REPO_DIR="$(claude_config_repo "$script_dir")" || exit 1
fi

# Not $REPO_DIR/logs: REPO_DIR is a worktree that automation commits from, and
# `logs/` is not ignored there.
LOG="${CLAUDE_SUBMODULE_LOG:-$HOME/.claude/logs/submodule-update.log}"
WT_PARENT="${CLAUDE_SUBMODULE_WORKTREE_PARENT:-${TMPDIR:-/tmp}}"
mkdir -p "$(dirname "$LOG")"

log() { echo "[$(date -Iseconds)] $*" | tee -a "$LOG"; }

deps_dev_ok() {
  local owner_repo="$1"   # e.g. "nidhinjs/prompt-master"
  local encoded
  encoded=$(python3 -c "import urllib.parse; print(urllib.parse.quote('github.com/$owner_repo', safe=''))")
  local url="https://api.deps.dev/v3/projects/${encoded}"

  local response
  response=$(curl -sf --max-time 15 "$url" 2>/dev/null) || {
    log "  deps.dev: no data for $owner_repo — skipping security check (allowing update)"
    return 0
  }

  local score vulns
  score=$(echo "$response" | jq -r '.scorecard.score // "n/a"')
  vulns=$(echo "$response" | jq '[.advisories // [] | .[] | select(.severity == "CRITICAL" or .severity == "HIGH")] | length')

  log "  deps.dev score: $score  |  critical/high advisories: $vulns"

  if [ "$vulns" -gt 0 ]; then
    log "  BLOCKED: $vulns critical/high advisory/ies. Manual review required."
    return 1
  fi
  return 0
}

# Worktrees this run created; removed on every exit path.
CREATED_WT=()
cleanup() {
  local wt
  for wt in "${CREATED_WT[@]+"${CREATED_WT[@]}"}"; do
    git -C "$REPO_DIR" worktree remove --force "$wt" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT

update_submodule() {
  local name="$1" path="$2" url="$3"   # from origin/master's .gitmodules
  local short
  short=$(basename "$path")

  log "--- $short ---"

  # Extract owner/repo from https://github.com/owner/repo.git or git@github.com:owner/repo.git
  local owner_repo
  owner_repo=$(echo "$url" | sed -E 's|.*github\.com[:/]||; s|\.git$||')

  local current latest
  current=$(git -C "$REPO_DIR" ls-tree origin/master -- "$path" | awk '$2 == "commit" {print $3}')
  if [ -z "$current" ]; then
    log "  .gitmodules lists $path but origin/master has no gitlink there — skipping"
    return 0
  fi
  latest=$(git ls-remote "$url" HEAD 2>/dev/null | awk '{print $1}')

  if [ -z "$latest" ]; then
    log "  Could not resolve upstream HEAD — skipping"
    return 0
  fi

  if [ "$latest" = "$current" ]; then
    log "  Up to date at ${current:0:8}"
    return 0
  fi

  log "  Update available: ${current:0:8} → ${latest:0:8}"

  if ! deps_dev_ok "$owner_repo"; then
    return 0
  fi

  local branch="chore/auto-update-${short}-${latest:0:8}"
  local title="chore: auto-update $short to ${latest:0:8}"
  local body="Automated weekly bump of \`$path\` from \`${current:0:8}\` to \`${latest:0:8}\` (upstream HEAD of $url). deps.dev reported no critical/high advisories.

Opened by scripts/update-submodules.sh from a throwaway worktree; the live ~/.claude checkout was not touched. After merge, claude-pull.sh fast-forwards it and runs \`git submodule update --init\`."

  # Called as `update_submodule ... || rc=1`, where bash ignores `set -e`, so
  # every step below checks its own status.
  if git -C "$REPO_DIR" ls-remote --exit-code --heads origin "$branch" >/dev/null 2>&1; then
    # A branch without a PR (a run that failed at `gh pr create`) must not be
    # skipped, so ask GitHub.
    local prs
    prs=$(cd "$REPO_DIR" && gh pr list --head "$branch" --state all --json number --jq length 2>/dev/null)
    if ! [[ "$prs" =~ ^[0-9]+$ ]]; then
      log "  $branch is on origin but its PR state could not be read (gh pr list failed)"
      return 1
    fi
    if [ "$prs" != 0 ]; then
      log "  $branch already on origin (PR open or merged) — nothing to do"
      return 0
    fi
    local pr_url
    if pr_url=$(cd "$REPO_DIR" && gh pr create --head "$branch" --title "$title" --body "$body" 2>&1); then
      log "  $branch was on origin without a PR (earlier run failed); opened $pr_url"
      return 0
    fi
    log "  $branch is on origin but still has no PR: $pr_url"
    return 1
  fi

  # Detached, so the push names a branch on origin only and nothing local has
  # to be deleted afterwards.
  local wt
  wt=$(mktemp -d "$WT_PARENT/claude-submodule-bump.XXXXXX") || return 1   # empty dir: worktree add accepts it
  if ! git -C "$REPO_DIR" worktree add --quiet --detach "$wt" origin/master; then
    log "  could not create the throwaway worktree $wt"
    rmdir "$wt" 2>/dev/null || true
    return 1
  fi
  CREATED_WT+=("$wt")

  # Move the gitlink without cloning the submodule: the pin is just the commit
  # id recorded in the superproject's tree.
  if ! git -C "$wt" update-index --cacheinfo "160000,$latest,$path" \
    || ! git -C "$wt" commit --quiet -m "$title"; then
    log "  could not commit the bump in $wt — nothing pushed"
    return 1
  fi
  if ! git -C "$wt" push --quiet origin "HEAD:refs/heads/$branch"; then
    log "  could not push $branch"
    return 1
  fi

  local pr_url
  if pr_url=$(cd "$wt" && gh pr create --head "$branch" --title "$title" --body "$body" 2>&1); then
    log "  Pushed $branch and opened $pr_url"
  else
    log "  Pushed $branch but could not open the PR (the next run retries): $pr_url"
    return 1
  fi

  git -C "$REPO_DIR" worktree remove --force "$wt"
  CREATED_WT=()
}

log "====== Submodule update run ======"

# Fetch only refs/remotes/origin/master; the checkout's own refs do not move.
git -C "$REPO_DIR" fetch --quiet origin master

# Enumerate submodules from origin/master's .gitmodules, not the live working
# tree, so an uninitialised or stale checkout cannot hide (or invent) one.
rc=0
while IFS= read -r key; do
  name=${key#submodule.}; name=${name%.path}
  path=$(git -C "$REPO_DIR" config --blob origin/master:.gitmodules "submodule.$name.path")
  url=$(git -C "$REPO_DIR" config --blob origin/master:.gitmodules "submodule.$name.url" || true)
  [ -n "$url" ] || { log "--- $name --- no url in .gitmodules — skipping"; continue; }
  update_submodule "$name" "$path" "$url" || rc=1
done < <(git -C "$REPO_DIR" config --blob origin/master:.gitmodules --name-only --get-regexp '^submodule\..*\.path$' 2>/dev/null || true)

log "====== Done ======"
exit "$rc"
