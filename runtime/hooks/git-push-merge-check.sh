#!/usr/bin/env bash
# PreToolUse hook: on a git push, if the checked-out branch is behind
# origin/<default>, tell Claude to merge first. Advisory: always exits 0. The
# matcher screens only by tool name, so git-push commands are filtered here.
# Not redundant with bash-guard.py's nixos push gate, which hard-denies only on
# nixos-config remotes; this runs in every repo.
set -euo pipefail

input=$(cat)

tool_name=$(jq -r '.tool_name // empty' <<<"$input")
case "$tool_name" in
  Bash) ;;
  *) exit 0 ;;
esac

cmd=$(jq -r '.tool_input.command // empty' <<<"$input")
[ -n "$cmd" ] || exit 0

# Recognize `git push`, `git -C path push`, `git -c foo=bar push`, etc. A force
# push rewrites history on purpose, so it gets no merge advice.
if ! grep -qE '(^|[[:space:];&|])git([[:space:]]+-[A-Za-z]+([[:space:]]+[^[:space:];&|]+)?)*[[:space:]]+push([[:space:]]|$)' <<<"$cmd"; then
  exit 0
fi
if grep -qE '(^|[[:space:]])(--force([=[:space:]]|$)|-f([[:space:]]|$)|--force-with-lease)' <<<"$cmd"; then
  exit 0
fi

hook_cwd=$(jq -r '.cwd // empty' <<<"$input")
work_cwd="$hook_cwd"
if [[ "$cmd" =~ git[[:space:]]+-C[[:space:]]+([^[:space:];&|]+) ]]; then
  work_cwd="${BASH_REMATCH[1]}"
fi
[ -n "$work_cwd" ] && [ -d "$work_cwd" ] || exit 0

git -C "$work_cwd" rev-parse --git-dir >/dev/null 2>&1 || exit 0

# Default branch via origin/HEAD. If unset (e.g. fresh clone without
# `git remote set-head`), try `main` then `master`.
default_branch=$(git -C "$work_cwd" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||' || true)
if [ -z "$default_branch" ]; then
  for candidate in main master; do
    if git -C "$work_cwd" show-ref --verify --quiet "refs/remotes/origin/$candidate"; then
      default_branch="$candidate"
      break
    fi
  done
fi
[ -n "$default_branch" ] || exit 0

current_branch=$(git -C "$work_cwd" rev-parse --abbrev-ref HEAD 2>/dev/null || true)
[ -n "$current_branch" ] && [ "$current_branch" != "HEAD" ] || exit 0
[ "$current_branch" = "$default_branch" ] && exit 0

# Short timeout: on a slow network, count against the local origin/<default>
# rather than block the push.
timeout 8 git -C "$work_cwd" fetch --quiet --no-tags origin "$default_branch" 2>/dev/null || true

behind=$(git -C "$work_cwd" rev-list --count "HEAD..origin/$default_branch" 2>/dev/null || echo 0)
[ "$behind" -eq 0 ] && exit 0

msg=$(cat <<EOF
[git-push-merge-check] STRONG RECOMMENDATION: branch '$current_branch' is $behind commit(s) behind 'origin/$default_branch'.

Before pushing, merge the default branch in so the PR lands up-to-date and Jonathan doesn't have to click "Update branch" in GitHub:

  git -C $work_cwd fetch origin $default_branch
  git -C $work_cwd merge origin/$default_branch

Then re-run the push. If the merge produces conflicts, resolve them first. The push is NOT blocked — proceed without merging only if you have a specific reason (e.g. the user explicitly said not to merge, or the upstream commits are irrelevant to this PR).
EOF
)

jq -n --arg msg "$msg" '{
  systemMessage: $msg,
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    additionalContext: $msg
  }
}'
exit 0
