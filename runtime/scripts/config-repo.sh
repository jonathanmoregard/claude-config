#!/usr/bin/env bash
# Where the claude-config dev repository is. SINGLE SOURCE OF TRUTH for scripts
# that are reached through the runtime projection.
#
# Sourced, not executed (mode 0644):
#
#   source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/config-repo.sh"
#   repo="$(claude_config_repo "$some_hint_dir")" || exit 1
#
# WHY THIS EXISTS. `~/.claude/scripts` is a symlink into `~/.claude/runtime`, a
# bind mount exposing the deploy clone's `runtime/` subtree alone, and that
# clone's `.git` sits above the mount, where walking up from the resolved path
# never reaches it. A script cannot find the repository by asking git about its
# own location, so the rule lives here, once, for every caller
# (claude-worktree.sh, update-submodules.sh).
#
# The answer is the DEV repository, `~/Repos/claude-config`: a bare repository
# (core.bare=true, no working tree, git dir still at `.git`) that only hosts the
# linked worktrees development happens in. The answer is printed as the path
# `git -C` takes, so `git -C "$repo" worktree add ...` and `git -C "$repo"
# fetch` work on it; anything that needs a working tree (`status`,
# `--show-toplevel`) does not, by design.
#
# `hooks/claude-pull-health.py` answers a different question ("which tree is
# being pulled") with a different path: the DEPLOY clone under
# /var/lib/claude-runtime, the only tree a puller touches. A change that makes
# either resolver match the other breaks whichever one it touches.
#
# Resolution order, and why. The callers are DEVELOPMENT tools (they make
# worktrees for PRs), so they anchor on the dev repository, never on the tree
# that serves ~/.claude:
#
#   1. $CLAUDE_CONFIG_REPO   An explicit override outranks everything, so a
#                            second repository can be addressed without
#                            touching the live tree. A value that is not a git
#                            repository is an error, never a silent
#                            fall-through — the caller asked for something
#                            specific.
#   2. ~/Repos/claude-config The dev repository, by name.
#   3. the hint directory    The caller's own location. Keeps a developer
#                            running the script from inside some other clone
#                            of the repository working. A hint inside a linked
#                            worktree resolves to that worktree's repository.
#
# The deploy clone ($CLAUDE_DEPLOY_CHECKOUT, default
# /var/lib/claude-runtime/checkout) is never an answer, nor is anything under
# its parent directory. Landing there is a bug, so it fails loudly instead of
# returning it. Setting CLAUDE_DEPLOY_CHECKOUT lets tests point this at a
# fixture path.
#
# Prints the repository on stdout. On failure prints a diagnostic naming every
# path it tried on stderr and returns 1, so a caller can die with one line and
# the operator still learns where to look.

# _claude_config_repo_of <dir>: the repository <dir> belongs to, as a path
# `git -C` takes. The shared git dir is `<repo>/.git` for a checkout, a linked
# worktree and the bare dev repository alike, so its parent is the answer. A
# git dir not named `.git` (a conventional bare repository) is no answer: the
# host's safe.bareRepository=explicit makes `git -C` refuse it, and git already
# fails above when it is named directly. Reached from inside one of its linked
# worktrees, that worktree is the anchor instead (refs are shared).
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
