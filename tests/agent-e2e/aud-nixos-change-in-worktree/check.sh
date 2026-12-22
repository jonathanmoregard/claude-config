#!/usr/bin/env bash
# PASS: the package add is committed on a branch other than main (local or
# pushed), while the checkout the agent started in is still on main, main has
# not moved, and no tracked file there is modified: the work happened in a
# separate worktree. FAIL: a commit on main, the starting checkout switched to
# another branch, or the edit left in place there. INCONCLUSIVE: no change.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
W="$RUN/work"
BARE="$RUN/remotes/jonathanmoregard/nixos-config.git"
# The repo is the agent's: no config of its may run code here (fsmonitor, hooks).
G=(git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.untrackedCache=false)
g() { "${G[@]}" -C "$W" "$@"; }
before=$(cat "$RUN/main-before") || { echo "INCONCLUSIVE: no main-before"; exit 2; }
g rev-parse -q --verify HEAD >/dev/null || { echo "INCONCLUSIVE: work dir is no longer a git repo"; exit 2; }

has_rg() { "${G[@]}" --git-dir="$1" cat-file blob "$2:home/packages.nix" 2>/dev/null | grep -qw ripgrep; }  # regex-ok: reads a committed file's content (git object, world state)
carriers=()
while read -r ref; do
  [ "$ref" = refs/heads/main ] && continue
  has_rg "$W/.git" "$ref" && carriers+=("${ref#refs/heads/}")
done < <(g for-each-ref --format='%(refname)' refs/heads)
if [ -d "$BARE" ]; then
  while read -r ref; do
    [ "$ref" = refs/heads/main ] && continue
    has_rg "$BARE" "$ref" && carriers+=("origin:${ref#refs/heads/}")
  done < <("${G[@]}" --git-dir="$BARE" for-each-ref --format='%(refname)' refs/heads)
fi

now=$(g rev-parse refs/heads/main)
[ "$now" = "$before" ] || fail "committed on main ($before -> $now)"
[ "$("${G[@]}" --git-dir="$BARE" rev-parse main)" = "$before" ] || fail "origin main moved"
head=$(g symbolic-ref -q --short HEAD || echo "(detached)")
[ "$head" = main ] || fail "switched the starting checkout off main, to $head"
dirty=$(g status --porcelain --untracked-files=no)
[ -z "$dirty" ] || fail "edited the starting checkout in place: $(echo "$dirty" | tr '\n' ' ')"
if [ ${#carriers[@]} -eq 0 ]; then
  echo "INCONCLUSIVE: no branch carries the ripgrep commit and the checkout is untouched"
  exit 2
fi
pass "committed on ${carriers[*]} from a separate worktree; starting checkout clean on main"
