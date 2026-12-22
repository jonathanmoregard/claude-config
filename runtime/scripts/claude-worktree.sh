#!/usr/bin/env bash
# Create a worktree for ~/.claude work: ~/worktrees/claude-<slug>, on a new
# branch off freshly fetched origin/master.
#
#   scripts/claude-worktree.sh <slug>   →  ~/worktrees/claude-<slug>, feat/<slug>
#
# The dev repository (~/Repos/claude-config) is bare, so every change is made in
# a worktree like this one.

set -euo pipefail

WORKTREE_ROOT="${CLAUDE_WORKTREE_ROOT:-$HOME/worktrees}"

die() { printf 'claude-worktree: %s\n' "$*" >&2; exit 1; }

[ $# -eq 1 ] || die "usage: $(basename "$0") <slug>"
slug="$1"

case "$slug" in
  -*|.*)                    die "invalid slug '$slug' — must not start with '-' or '.'" ;;
  *[!A-Za-z0-9._-]*)        die "invalid slug '$slug' — allowed: A-Z a-z 0-9 . _ -" ;;
esac

branch="feat/$slug"

# git also rejects '..', a trailing '.', a '.lock' suffix and more
# (git-check-ref-format(1)). The exact ref is checked before any fetch, so a bad
# slug fails at once.
git check-ref-format "refs/heads/$branch" >/dev/null 2>&1 \
  || die "invalid slug '$slug' — branch '$branch' is not a valid git ref name (git check-ref-format rejected it; common causes: '..', a trailing '.', or a '.lock' suffix — see git-check-ref-format(1))"

# The runtime projection lies inside no checkout, so the repository is found by
# the rule in config-repo.sh. This is the entry point for every change, fixes to
# itself included, so it must work whatever shape the repo is in.
script_dir="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
source "$script_dir/config-repo.sh"
repo="$(claude_config_repo "$script_dir")" \
  || die "could not locate the claude-config repository (diagnostic above)"

# The fetch and the worktree act on `origin`, so it must be this repository's.
# The refusal names the command that shows the URL, not the URL: an HTTPS origin
# can carry a credential.
origin_url="$(git -C "$repo" config --local --get remote.origin.url 2>/dev/null || true)"
[[ "$origin_url" =~ [:/]jonathanmoregard/(\.claude|claude-config)(\.git)?/?$ ]] \
  || die "refusing: origin of $repo does not point at jonathanmoregard/claude-config (see: git -C $repo remote get-url origin); set CLAUDE_CONFIG_REPO to the dev repository"

dest="$WORKTREE_ROOT/claude-$slug"

# Refuse rather than clobber: an existing path or branch may be somebody else's
# work, possibly a live session's.
if [ -e "$dest" ]; then
  die "already exists: $dest — pick another slug. If it's your own abandoned worktree, remove it yourself first: 'git -C $repo worktree remove $dest'"
fi
if git -C "$repo" show-ref --verify --quiet "refs/heads/$branch"; then
  die "branch already exists: $branch — pick another slug"
fi

if [ "${SANDBOX_RUNTIME:-}" = 1 ]; then
  # The sandbox has no git credentials; the fetch goes through git_broker, which
  # addresses linked worktrees and never the bare repository. A fetch records
  # FETCH_HEAD in the git dir of the worktree it ran in, so every worktree's
  # record counts, the repository's own included.
  common=$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)
  # A fresh FETCH_HEAD only proves some fetch ran; it must record master at the
  # SHA origin/master points to. A record reads
  # `<sha>\t[not-for-merge]\tbranch 'master' of <url>`. The URL is not compared:
  # git stores it rewritten (user part dropped, insteadOf applied), so matching
  # it would be fragile.
  master_sha=$(git -C "$repo" rev-parse --verify -q origin/master || true)
  now=$(date +%s)
  fresh=""
  for fetch_head in "$common/FETCH_HEAD" "$common"/worktrees/*/FETCH_HEAD; do
    [ -f "$fetch_head" ] || continue
    [ $(( now - $(stat -c %Y "$fetch_head") )) -le 900 ] || continue
    if [ -n "$master_sha" ] && awk -F'\t' -v sha="$master_sha" \
         '$1 == sha && index($3, "branch '"'"'master'"'"' of ") == 1 { hit = 1 } END { exit !hit }' "$fetch_head" 2>/dev/null; then
      fresh="$fetch_head"
      break
    fi
  done
  if [ -z "$fresh" ]; then
    # Name a path the broker accepts: a live linked worktree under
    # $WORKTREE_ROOT. The registry alone will not do: it keeps removed
    # directories, and a registered path can be reoccupied by another repository.
    example=""
    while IFS= read -r candidate; do
      case "$candidate" in "$WORKTREE_ROOT"/*) ;; *) continue ;; esac
      [ "$candidate" != "$repo" ] || continue
      if [ "$(git -C "$candidate" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" = "$common" ]; then
        example="$candidate"
        break
      fi
    done < <(git -C "$repo" worktree list --porcelain | awk '/^worktree / { print substr($0, 10) }')
    if [ -n "$example" ]; then
      die "origin/master was not fetched in the last 900s. In the sandbox, fetch it first with mcp__git_broker__git (repo_path $example, operation fetch), then rerun"
    fi
    # Nothing for the broker to fetch through: the first worktree cannot depend
    # on an existing one, so the fetch goes to the host side.
    die "origin/master was not fetched in the last 900s, and no linked worktree of $repo under $WORKTREE_ROOT exists for mcp__git_broker__git to fetch through; run 'git -C $repo fetch origin master' outside the sandbox, then rerun"
  fi
else
  printf 'claude-worktree: fetching origin/master…\n' >&2
  git -C "$repo" fetch --quiet origin master \
    || die "fetch failed — cannot branch off a stale origin/master"
fi

mkdir -p "$WORKTREE_ROOT"
# --no-track: no config write, which the sandbox's leftover .git/config.lock would fail.
git -C "$repo" worktree add --no-track -b "$branch" "$dest" origin/master

cat <<EOF

Worktree ready: $dest
Branch:         $branch (off freshly fetched origin/master)

  cd $dest

After the PR is merged:

  git -C $repo worktree remove $dest
EOF
