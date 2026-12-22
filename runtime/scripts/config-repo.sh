#!/usr/bin/env bash
# Where the claude-config dev repository is, for scripts reached through the
# runtime projection. Sourced, not executed (mode 0644):
#
#   source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/config-repo.sh"
#   repo="$(claude_config_repo "$some_hint_dir")" || exit 1
#
# ~/.claude/scripts is a symlink into ~/.claude/runtime, a bind mount of the
# deploy clone's runtime/ alone, whose .git sits above the mount, so git cannot
# find the repository from there.
#
# The answer is $CLAUDE_CONFIG_REPO when set, else the bare dev repository
# ~/Repos/claude-config (it takes `git -C "$repo" worktree add` and `fetch` but
# not `status`), else the hint directory's repository. It differs on purpose from
# hooks/claude-pull-health.py, which answers with the deploy clone; making either
# match the other breaks it. The deploy clone is never an answer here.

# _claude_config_repo_of <dir>: the repository <dir> belongs to, as a path
# `git -C` takes. The shared git dir is `<repo>/.git` for a checkout, a linked
# worktree and the bare dev repository alike, so its parent is the answer. A git
# dir not named `.git` is no answer: safe.bareRepository=explicit makes `git -C`
# refuse it, so from inside one of its linked worktrees that worktree is the answer.
_claude_config_repo_of() {
  local common
  common="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 1
  case "$common" in
    */.git) printf '%s\n' "${common%/.git}" ;;
    *)      git -C "$1" rev-parse --show-toplevel 2>/dev/null ;;
  esac
}

claude_config_repo() {
  local hint="${1:-}" dev="$HOME/Repos/claude-config" repo="" deploy_root

  if [ -n "${CLAUDE_CONFIG_REPO:-}" ]; then
    repo="$(_claude_config_repo_of "$CLAUDE_CONFIG_REPO")" || {
      printf 'CLAUDE_CONFIG_REPO is not a git repository git -C can address: %s (a bare repository whose git dir is not named .git is refused under safe.bareRepository=explicit; name one of its linked worktrees instead)\n' "$CLAUDE_CONFIG_REPO" >&2
      return 1
    }
  else
    repo="$(_claude_config_repo_of "$dev")" || repo=""
    if [ -z "$repo" ] && [ -n "$hint" ]; then
      repo="$(_claude_config_repo_of "$hint")" || repo=""
    fi
    if [ -z "$repo" ]; then
      printf 'no claude-config repository found — %s is not a git repository (the caller at %s is outside any repository); set CLAUDE_CONFIG_REPO to the dev repository\n' \
        "$dev" "${hint:-the caller}" >&2
      return 1
    fi
  fi

  deploy_root="$(dirname "$(realpath -m "${CLAUDE_DEPLOY_CHECKOUT:-/var/lib/claude-runtime/checkout}")")"
  case "$(realpath -m "$repo")/" in
    "$deploy_root"/*)
      printf 'refusing to use the deploy clone %s (under %s) as the config repo; that tree serves ~/.claude and is not for development — set CLAUDE_CONFIG_REPO to the dev repository to be explicit\n' \
        "$repo" "$deploy_root" >&2
      return 1
      ;;
  esac
  printf '%s\n' "$repo"
}
