#!/usr/bin/env bash
# Create a worktree for ~/.claude work: ~/worktrees/claude-<slug>, on a new
# branch off freshly fetched origin/master.
#
#   scripts/claude-worktree.sh <slug>   →  ~/worktrees/claude-<slug>, feat/<slug>
#
# The dev repository (~/Repos/claude-config) is bare: no working tree, only the
# objects, refs and the registry of linked worktrees, so every change is made in
# a worktree like the one this creates.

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

# The charset check above is necessary but not sufficient: git also rejects
# '..' anywhere, a trailing '.', a '.lock' suffix, and a few other patterns
# no simple charset check can see (git-check-ref-format(1)). Validate the
# exact ref this script is about to create, before fetching anything, so a
# bad slug fails immediately instead of mid-flow at `worktree add` with a
# raw git error.
git check-ref-format "refs/heads/$branch" >/dev/null 2>&1 \
  || die "invalid slug '$slug' — branch '$branch' is not a valid git ref name (git check-ref-format rejected it; common causes: '..', a trailing '.', or a '.lock' suffix — see git-check-ref-format(1))"

# This script runs from the runtime projection, which lies inside no checkout,
# so the repository is found by rule, not by asking git about this file's
# location. scripts/config-repo.sh owns that rule and explains it. This is the
# mandated entry point for every change to the repository, including the ones
# that would fix it, so it has to keep working whatever shape the repo is in.
script_dir="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
source "$script_dir/config-repo.sh"
repo="$(claude_config_repo "$script_dir")" \
  || die "could not locate the claude-config repository (diagnostic above)"

# The fetch and the worktree below act on the remote named `origin`, so that
# exact remote has to be this repository's: a clone of something else at the
# default path, or a mistaken CLAUDE_CONFIG_REPO, is refused before anything
# is fetched or created there. The refusal names the command that shows the
# URL rather than the URL itself: an HTTPS origin can carry a credential.
origin_url="$(git -C "$repo" config --local --get remote.origin.url 2>/dev/null || true)"
[[ "$origin_url" =~ [:/]jonathanmoregard/(\.claude|claude-config)(\.git)?/?$ ]] \
  || die "refusing: origin of $repo does not point at jonathanmoregard/claude-config (see: git -C $repo remote get-url origin); set CLAUDE_CONFIG_REPO to the dev repository"

dest="$WORKTREE_ROOT/claude-$slug"

# Refuse rather than clobber: an existing path or branch means somebody else's
# work, possibly a live session's — never hand out a ready-made removal
# command for a path that may not be the caller's to remove.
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
  # A fresh FETCH_HEAD only proves some fetch ran; it must have fetched master,
  # at the SHA origin/master now points to. A record reads
  # `<sha>\t[not-for-merge]\tbranch 'master' of <url>`. The URL is not compared:
  # git records it anonymised and rewritten (user part dropped, insteadOf
  # applied, `.git` trimmed), so matching it is fragile and a miss would refuse
  # every sandbox worktree, against a same-SHA master fetched from a second remote.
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
  # Name a path the broker accepts: a live linked worktree of this repository
  # under $WORKTREE_ROOT, where this helper puts them and the broker addresses
  # them. The registry alone will not do: it keeps entries for removed
  # directories, a registered path can be reoccupied by another repository,
  # and a worktree elsewhere lies outside the broker's roots.
  example=""
  while IFS= read -r candidate; do
    case "$candidate" in "$WORKTREE_ROOT"/*) ;; *) continue ;; esac
    [ "$candidate" != "$repo" ] || continue
    if [ "$(git -C "$candidate" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" = "$common" ]; then
      example="$candidate"
      break
    fi
  done < <(git -C "$repo" worktree list --porcelain | awk '/^worktree / { print substr($0, 10) }')
  if [ -z "$fresh" ]; then
    if [ -n "$example" ]; then
      die "origin/master was not fetched in the last 900s. In the sandbox, fetch it first with mcp__git_broker__git (repo_path $example, operation fetch), then rerun"
    fi
    # Nothing for the broker to fetch through: the first worktree cannot depend
    # on an existing one, so the fetch goes to the host side.
    die "origin/master was not fetched in the last 900s, and no linked worktree of $repo under $WORKTREE_ROOT exists for mcp__git_broker__git to fetch through; run 'git -C $repo fetch origin master' outside the sandbox, then rerun"
  fi
  # The sandbox also mounts the worktree registry (.git/worktrees) read-only,
  # so the add is the broker's as well: its worktree_add runs on the host, with
  # --no-track. Slug, origin and freshness were checked above; the call named
  # here is the one this helper would make.
  if [ -n "$example" ]; then
    die "origin/master is fresh. In the sandbox the worktree registry is read-only, so create the worktree with mcp__git_broker__git (repo_path $example, operation worktree_add, branch $branch, create true, start_point origin/master, worktree_path $dest)"
  fi
  die "origin/master is fresh, but in the sandbox the worktree registry is read-only and no linked worktree of $repo under $WORKTREE_ROOT exists for mcp__git_broker__git to add through; run '$0 $slug' outside the sandbox"
else
  printf 'claude-worktree: fetching origin/master…\n' >&2
  git -C "$repo" fetch --quiet origin master \
    || die "fetch failed — cannot branch off a stale origin/master"
fi

mkdir -p "$WORKTREE_ROOT"
# --no-track: tracking keys go into the repository config, and the sandbox
# leaves that locked on the host (its read-only placeholder for config.lock
# stays behind as an empty file). The add itself writes only the registry, so
# it succeeds with that lock in place; the broker records origin/<branch> as
# upstream when it pushes with set_upstream.
git -C "$repo" worktree add --no-track -b "$branch" "$dest" origin/master

cat <<EOF

Worktree ready: $dest
Branch:         $branch (off freshly fetched origin/master)

  cd $dest

After the PR is merged:

  git -C $repo worktree remove $dest
EOF
