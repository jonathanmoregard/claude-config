#!/usr/bin/env bash
# The worktree helper and the checkout resolver against the dev repository's
# real shape: ~/Repos/claude-config is a bare repository (its git dir stays at
# .git, core.bare=true, no working tree) that only hosts linked worktrees, and
# the scripts reach it through the runtime projection, from a directory that is
# inside no checkout at all.
#
# Nothing here touches the real dev repository, the real global git config or
# the network: HOME, the global config and the origin are per-run fakes.
#
# Run:  tests/test_claude_worktree.sh
set -u

REPO_ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
# Run from a sandboxed shell, the helper would inherit SANDBOX_RUNTIME=1 and
# skip its fetch; the sandbox cases below set it themselves.
unset SANDBOX_RUNTIME CLAUDE_CONFIG_REPO
PASS=0
FAIL=0
ok()  { PASS=$((PASS + 1)); printf 'PASS %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf 'FAIL %s: %s\n' "$1" "$2" >&2; }

ROOT="$(mktemp -d "${TMPDIR:-/tmp}/claude-worktree-test.XXXXXX")"
cleanup() { [ -n "$ROOT" ] && [ -d "$ROOT" ] && rm -rf -- "$ROOT"; }
trap cleanup EXIT

export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.invalid
export GIT_EDITOR=true
# The host refuses implicit bare repositories (safe.bareRepository=explicit in
# the system config). The dev repository keeps its .git directory precisely so
# that `git -C` still answers under that setting; the fixture mirrors it.
printf '[init]\n\tdefaultBranch = master\n[safe]\n\tbareRepository = explicit\n' > "$ROOT/global.gitconfig"
export GIT_CONFIG_GLOBAL="$ROOT/global.gitconfig"
export GIT_CONFIG_SYSTEM=/dev/null

SRC_SCRIPTS="$REPO_ROOT/runtime/scripts"

# Run a command; capture output and exit status into OUT / RC.
try() { OUT="$("$@" 2>&1)"; RC=$?; }
expect_refused() { # <name> <grep-pattern> <cmd...>: non-zero exit AND our message.
  local name="$1" pat="$2"; shift 2
  try "$@"
  if [ "$RC" -ne 0 ] && printf '%s' "$OUT" | grep -q -- "$pat"; then ok "$name"
  else bad "$name" "rc=$RC output=$(printf '%s' "$OUT" | head -8 | tr '\n' ' ')"; fi
}
expect_ok() {
  local name="$1"; shift
  try "$@"
  if [ "$RC" -eq 0 ]; then ok "$name"
  else bad "$name" "rc=$RC output=$(printf '%s' "$OUT" | head -8 | tr '\n' ' ')"; fi
}
head_of() { git -C "$1" rev-parse "${2:-HEAD}"; }
branch_of() { git -C "$1" symbolic-ref --quiet --short HEAD || printf '(detached)'; }
common_of() { git -C "$1" rev-parse --path-format=absolute --git-common-dir; }

# bare_clone <origin> <dest>: the dev repository's shape. A clone whose working
# tree is removed and whose config says bare; the git dir stays at <dest>/.git.
bare_clone() {
  git clone -q "$1" "$2"
  git -C "$2" config core.bare true
  find "$2" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -r -- {} +
}

# --- an origin that looks like jonathanmoregard/claude-config ---------------
ORIGIN="$ROOT/remote/jonathanmoregard/claude-config.git"
mkdir -p "$(dirname "$ORIGIN")"
git init -q --bare -b master "$ORIGIN"
git init -q -b master "$ROOT/seed"
(
  cd "$ROOT/seed" || exit 1
  mkdir -p runtime/scripts
  for s in claude-worktree.sh config-repo.sh update-submodules.sh; do
    cp -a "$SRC_SCRIPTS/$s" runtime/scripts/
  done
  printf 'seed\n' > tracked.txt
  git add -A
  git commit -qm seed
  git remote add origin "$ORIGIN"
  git push -q -u origin master
)

# Push a new commit to origin/master from an independent clone.
advance_origin() { # advance_origin <file> <content>
  local w="$ROOT/writer"
  [ -d "$w" ] || git clone -q "$ORIGIN" "$w"
  git -C "$w" pull -q --ff-only origin master
  printf '%s\n' "$2" > "$w/$1"
  git -C "$w" add -A
  git -C "$w" commit -qm "remote: $1"
  git -C "$w" push -q origin master
}

# --- the production shape ----------------------------------------------------
# ~/.claude/scripts is a symlink into the projected runtime, which lies inside
# no checkout; ~/Repos/claude-config is the bare dev repository.
HOME_DIR="$ROOT/home"
LIVE="$HOME_DIR/.claude"
DEV="$HOME_DIR/Repos/claude-config"
WT_ROOT="$ROOT/worktrees"
export CLAUDE_WORKTREE_ROOT="$WT_ROOT"
mkdir -p "$LIVE/runtime/scripts" "$HOME_DIR/Repos"
for s in claude-worktree.sh config-repo.sh update-submodules.sh; do
  cp -a "$SRC_SCRIPTS/$s" "$LIVE/runtime/scripts/"
done
ln -s runtime/scripts "$LIVE/scripts"
HELPER="$LIVE/scripts/claude-worktree.sh"
bare_clone "$ORIGIN" "$DEV"

if [ -z "$(git -C "$LIVE/scripts" rev-parse --git-dir 2>/dev/null)" ]; then
  ok "fixture: the projected scripts directory is outside any checkout"
else
  bad "fixture: the projected scripts directory is outside any checkout" \
    "git found $(git -C "$LIVE/scripts" rev-parse --git-dir 2>/dev/null)"
fi
if [ "$(git -C "$DEV" rev-parse --is-bare-repository)" = true ] && [ ! -e "$DEV/tracked.txt" ]; then
  ok "fixture: the dev repository is bare and has no working tree"
else
  bad "fixture: the dev repository is bare and has no working tree" "$(ls -A "$DEV" | tr '\n' ' ')"
fi

# --- the helper ---------------------------------------------------------------
expect_refused "helper rejects an invalid slug" 'invalid slug' env HOME="$HOME_DIR" "$HELPER" 'a/b'
# Registered worktrees the refusal must never name, all sorting before the one
# the helper creates below (`git worktree list` orders linked worktrees by
# path: '0' < 'f', and $ROOT/0-outside sorts before $ROOT/worktrees): a ghost
# whose directory is gone, a registered path a foreign repository now occupies,
# and a live worktree outside $CLAUDE_WORKTREE_ROOT, which the broker does not
# address. The precondition is pinned: the cases are vacuous unless the decoys
# come first.
GHOST="$WT_ROOT/claude-00-ghost"
FOREIGN="$WT_ROOT/claude-01-foreign"
OUTSIDE="$ROOT/0-outside"
git -C "$DEV" worktree add -q "$GHOST" -b feat/ghost origin/master
mv "$GHOST" "$GHOST-gone"
git -C "$DEV" worktree add -q "$FOREIGN" -b feat/foreign origin/master
mv "$FOREIGN" "$FOREIGN-gone"
git init -q "$FOREIGN"
git -C "$DEV" worktree add -q "$OUTSIDE" -b feat/outside origin/master
advance_origin upstream.txt two
STALE="$(head_of "$DEV" origin/master)"
expect_ok "helper creates a worktree from the bare dev repository" env HOME="$HOME_DIR" "$HELPER" first
LINKED="$WT_ROOT/claude-first"
if [ "$(branch_of "$LINKED")" = feat/first ] && [ "$(head_of "$LINKED")" = "$(head_of "$DEV" origin/master)" ] \
  && [ "$(head_of "$LINKED")" != "$STALE" ] && [ "$(common_of "$LINKED")" = "$DEV/.git" ]; then
  ok "the worktree is on feat/first at freshly fetched origin/master, attached to the dev repository"
else
  bad "the worktree is on feat/first at freshly fetched origin/master, attached to the dev repository" \
    "branch=$(branch_of "$LINKED") head=$(head_of "$LINKED") stale=$STALE common=$(common_of "$LINKED")"
fi
expect_refused "helper refuses an existing path" 'already exists' env HOME="$HOME_DIR" "$HELPER" first
git -C "$DEV" branch -q feat/taken origin/master
expect_refused "helper refuses an existing branch" 'branch already exists' env HOME="$HOME_DIR" "$HELPER" taken
# A repository whose origin is not claude-config is refused before any fetch or
# worktree, however it was selected.
git clone -q "$ORIGIN" "$ROOT/wrong-origin"
git -C "$ROOT/wrong-origin" remote set-url origin "$ROOT/remote/someone/project.git"
expect_refused "helper refuses a repository whose origin is not jonathanmoregard/claude-config" \
  'does not point at jonathanmoregard/claude-config' env HOME="$HOME_DIR" CLAUDE_CONFIG_REPO="$ROOT/wrong-origin" "$HELPER" wrong-origin
[ "$(git -C "$ROOT/wrong-origin" worktree list --porcelain | grep -c '^worktree ')" -eq 1 ] \
  && ok "the refused repository got no worktree" || bad "the refused repository got no worktree" "$(git -C "$ROOT/wrong-origin" worktree list)"

# The refusal never echoes the URL it rejected: an HTTPS origin can carry a
# credential in its userinfo, and the output lands in terminals and transcripts.
git -C "$ROOT/wrong-origin" remote set-url origin 'https://someone:s3cr3t@example.invalid/someone/project.git'
try env HOME="$HOME_DIR" CLAUDE_CONFIG_REPO="$ROOT/wrong-origin" "$HELPER" credential-origin
if [ "$RC" -ne 0 ] && printf '%s' "$OUT" | grep -q 'does not point at jonathanmoregard/claude-config' \
   && ! printf '%s' "$OUT" | grep -q 'example.invalid'; then
  ok "the refusal does not echo the origin URL, credential included"
else
  bad "the refusal does not echo the origin URL, credential included" \
    "rc=$RC output=$(printf '%s' "$OUT" | head -4 | tr '\n' ' ')"
fi

# In the sandbox the helper cannot fetch; a broker fetch has to have happened
# in the last 900 s. The broker addresses linked worktrees, never the bare
# repository, and a fetch run in a worktree records FETCH_HEAD in that
# worktree's git dir, so that is where the helper has to look. git records the
# remote's URL in FETCH_HEAD with a trailing `.git` stripped.
FH_URL="${ORIGIN%.git}"
dev_fh="$(git -C "$DEV" rev-parse --path-format=absolute --git-path FETCH_HEAD)"
linked_fh="$(git -C "$LINKED" rev-parse --path-format=absolute --git-path FETCH_HEAD)"
[ -f "$dev_fh" ] && touch -d '-1 hour' "$dev_fh"
rm -f "$linked_fh"
DECOYS="$(git -C "$DEV" worktree list --porcelain | awk '/^worktree / { print substr($0, 10) }' | sed -n '2,4p' | tr '\n' ' ')"
[ "$DECOYS" = "$OUTSIDE $GHOST $FOREIGN " ] && [ ! -d "$GHOST" ] \
  && [ "$(git -C "$FOREIGN" rev-parse --path-format=absolute --git-common-dir)" != "$DEV/.git" ] \
  && ok "precondition: the registry lists the outside, ghost and foreign worktrees before the helper's own" \
  || bad "precondition: the registry lists the outside, ghost and foreign worktrees before the helper's own" "decoys=$DECOYS"
expect_refused "sandboxed helper refuses when nothing fetched recently, and names the broker and a live worktree of this repository under the worktree root" \
  "mcp__git_broker__git (repo_path $LINKED" env HOME="$HOME_DIR" SANDBOX_RUNTIME=1 "$HELPER" sandbox-stale
# No linked worktree at all: the broker has nothing to fetch through, so the
# refusal hands the fetch to the host side instead of naming a placeholder.
LONE_HOME="$ROOT/lone-home"
mkdir -p "$LONE_HOME/Repos"
bare_clone "$ORIGIN" "$LONE_HOME/Repos/claude-config"
expect_refused "sandboxed helper with no linked worktree names the host-side fetch, not a placeholder" \
  "run 'git -C $LONE_HOME/Repos/claude-config fetch origin master' outside the sandbox" \
  env HOME="$LONE_HOME" SANDBOX_RUNTIME=1 "$HELPER" lone
master_sha="$(head_of "$DEV" origin/master)"
printf '%s\t\tbranch '"'"'other'"'"' of %s\n' "$master_sha" "$FH_URL" > "$linked_fh"
expect_refused "sandboxed helper refuses a fresh fetch that was not of master" 'mcp__git_broker__git' \
  env HOME="$HOME_DIR" SANDBOX_RUNTIME=1 "$HELPER" sandbox-other
printf '%s\t\tbranch '"'"'master'"'"' of %s\n' "$(head_of "$DEV" origin/master~1)" "$FH_URL" > "$linked_fh"
expect_refused "sandboxed helper refuses a master fetch that origin/master has since moved past" 'mcp__git_broker__git' \
  env HOME="$HOME_DIR" SANDBOX_RUNTIME=1 "$HELPER" sandbox-oldsha
printf '%s\t\tbranch '"'"'master'"'"' of %s\n' "$master_sha" "$FH_URL" > "$linked_fh"
# Fresh: the sandbox mounts the worktree registry read-only, so the helper
# stops before the add and names the broker's worktree_add, creating nothing.
expect_refused "sandboxed helper with a fresh broker fetch hands the add to the broker, naming branch, start point and path" \
  "operation worktree_add, branch feat/sandbox-fresh, create true, start_point origin/master, worktree_path $WT_ROOT/claude-sandbox-fresh)" \
  env HOME="$HOME_DIR" SANDBOX_RUNTIME=1 "$HELPER" sandbox-fresh
if [ ! -e "$WT_ROOT/claude-sandbox-fresh" ] && ! git -C "$DEV" show-ref --verify --quiet refs/heads/feat/sandbox-fresh; then
  ok "the sandboxed hand-off created neither the worktree nor the branch"
else
  bad "the sandboxed hand-off created neither the worktree nor the branch" \
    "dir=$(ls -d "$WT_ROOT/claude-sandbox-fresh" 2>&1) branch=$(git -C "$DEV" branch --list feat/sandbox-fresh)"
fi
touch -d '-1 hour' "$linked_fh"
printf '%s\t\tbranch '"'"'master'"'"' of %s\n' "$master_sha" "$FH_URL" > "$dev_fh"
expect_refused "sandboxed helper accepts a fresh fetch recorded in the bare repository itself and hands the add to the broker" \
  "operation worktree_add, branch feat/sandbox-fresh-bare" \
  env HOME="$HOME_DIR" SANDBOX_RUNTIME=1 "$HELPER" sandbox-fresh-bare
# A fresh fetch but no linked worktree: nothing for the broker to add through.
printf '%s\t\tbranch '"'"'master'"'"' of %s\n' "$(head_of "$LONE_HOME/Repos/claude-config" origin/master)" "$FH_URL" \
  > "$LONE_HOME/Repos/claude-config/.git/FETCH_HEAD"
expect_refused "sandboxed helper with a fresh fetch but no linked worktree names the host-side run" \
  'outside the sandbox' env HOME="$LONE_HOME" SANDBOX_RUNTIME=1 "$HELPER" lone-fresh
# On the host the helper adds the worktree itself. The sandbox leaves its
# read-only placeholder for .git/config.lock behind as an empty file, which
# makes every config write fail. The add writes only the registry, and the new
# branch gets no tracking keys (--no-track), so it succeeds with that lock in place.
touch "$DEV/.git/config.lock"
expect_ok "host-side helper creates the worktree with the sandbox's config.lock placeholder in place" \
  env HOME="$HOME_DIR" "$HELPER" sandbox-fresh
expect_ok "host-side helper creates a second worktree the same way" \
  env HOME="$HOME_DIR" "$HELPER" sandbox-fresh-bare
rm -f "$DEV/.git/config.lock"
if [ -z "$(git -C "$DEV" config --get-regexp '^branch\.feat/sandbox-fresh\.' 2>/dev/null)" ]; then
  ok "the new branch carries no tracking keys (the broker records upstream on push)"
else
  bad "the new branch carries no tracking keys (the broker records upstream on push)" \
    "$(git -C "$DEV" config --get-regexp '^branch\.feat/sandbox-fresh\.')"
fi

# --- linked worktrees are ordinary git ---------------------------------------
printf 'linked\n' >> "$LINKED/tracked.txt"
git -C "$LINKED" add tracked.txt
expect_ok "linked worktree: commit" git -C "$LINKED" commit -qm linked
expect_ok "linked worktree: amend" git -C "$LINKED" commit -q --amend --no-edit
advance_origin upstream.txt three
expect_ok "linked worktree: fetch and rebase onto origin/master" \
  bash -c "git -C '$LINKED' fetch -q origin && git -C '$LINKED' rebase -q origin/master"
expect_ok "linked worktree: push" git -C "$LINKED" push -q -u origin feat/first
expect_ok "git worktree remove through the bare repository works" \
  git -C "$DEV" worktree remove "$WT_ROOT/claude-sandbox-fresh"
expect_ok "git worktree remove from a sibling worktree works" \
  git -C "$LINKED" worktree remove "$WT_ROOT/claude-sandbox-fresh-bare"

# --- the resolver -----------------------------------------------------------
# Driven directly. Distinct repositories so the answer names which one won:
# the dev repository (~/Repos/claude-config, bare), the caller's own clone,
# a linked worktree of the dev repository, and a stand-in for the deploy clone
# that serves ~/.claude.
RES_HOME="$ROOT/res-home"
RES_DEV="$RES_HOME/Repos/claude-config"
RES_CALLER="$ROOT/res-caller"
RES_DEPLOY="$ROOT/res-deploy-root/checkout"
mkdir -p "$RES_HOME/Repos" "$(dirname "$RES_DEPLOY")"
bare_clone "$ORIGIN" "$RES_DEV"
git clone -q "$ORIGIN" "$RES_CALLER"
git clone -q "$ORIGIN" "$RES_DEPLOY"
git -C "$RES_DEV" worktree add -q "$ROOT/res-linked" -b feat/res origin/master
# resolve <hint> [VAR=value...]: print what claude_config_repo answers.
resolve() {
  local hint="$1"; shift
  env -u CLAUDE_CONFIG_REPO HOME="$RES_HOME" CLAUDE_DEPLOY_CHECKOUT="$RES_DEPLOY" "$@" \
    bash -c 'source "$1/config-repo.sh"; claude_config_repo "$2"' _ "$SRC_SCRIPTS" "$hint"
}
expect_resolves() {
  local name="$1" want="$2"; shift 2
  try resolve "$@"
  if [ "$RC" -eq 0 ] && [ "$OUT" = "$want" ]; then ok "$name"
  else bad "$name" "rc=$RC want=$want got=$(printf '%s' "$OUT" | head -4 | tr '\n' ' ')"; fi
}

expect_resolves "the bare dev repository outranks the caller's own clone" "$RES_DEV" "$RES_CALLER"
expect_resolves "CLAUDE_CONFIG_REPO outranks the dev repository" "$RES_CALLER" \
  "$ROOT/res-linked" CLAUDE_CONFIG_REPO="$RES_CALLER"
expect_resolves "CLAUDE_CONFIG_REPO may name a bare repository" "$RES_DEV" \
  "$RES_CALLER" CLAUDE_CONFIG_REPO="$RES_DEV"
expect_resolves "a caller inside the deploy clone resolves to the dev repository" "$RES_DEV" "$RES_DEPLOY"
expect_resolves "a caller inside the deploy clone's subtree resolves to the dev repository" "$RES_DEV" \
  "$RES_DEPLOY/runtime/scripts"
expect_resolves "no dev repository: the caller's own clone is the answer" "$RES_CALLER" "$RES_CALLER" \
  HOME="$ROOT/no-dev-home"
expect_resolves "no dev repository: a caller inside a linked worktree resolves to that worktree's repository" \
  "$RES_DEV" "$ROOT/res-linked" HOME="$ROOT/no-dev-home"
mkdir -p "$ROOT/no-dev-home"
expect_refused "nothing resolves: the diagnostic names the checkout it looked for" \
  'claude-config' resolve "$ROOT/no-dev-home" HOME="$ROOT/no-dev-home"
expect_refused "CLAUDE_CONFIG_REPO that is not a repository is an error, not a fall-through" \
  'CLAUDE_CONFIG_REPO' resolve "$RES_CALLER" CLAUDE_CONFIG_REPO="$ROOT/no-dev-home"

# A conventional bare repository (git dir not named .git) is a path `git -C`
# refuses under safe.bareRepository=explicit, so it is never the answer: a
# linked worktree of it is, and the bare dir itself is refused naming the way in.
git clone -q --bare "$ORIGIN" "$ROOT/conventional.git"
git --git-dir="$ROOT/conventional.git" worktree add -q "$ROOT/conventional-wt" -b feat/conv master
expect_resolves "a worktree of a conventional bare repository resolves to that worktree" \
  "$ROOT/conventional-wt" "$RES_CALLER" CLAUDE_CONFIG_REPO="$ROOT/conventional-wt"
if git -C "$OUT" show-ref --verify --quiet refs/heads/feat/conv; then ok "that answer is a path git -C accepts"
else bad "that answer is a path git -C accepts" "git -C $OUT failed"; fi
expect_refused "a conventional bare repository named directly is refused, naming its worktrees as the way in" \
  'linked worktrees' resolve "$RES_CALLER" CLAUDE_CONFIG_REPO="$ROOT/conventional.git"

# Never the deploy clone, however it is reached: a bug, not a result.
expect_refused "deploy clone as the only candidate is refused, not returned" \
  'CLAUDE_CONFIG_REPO' resolve "$RES_DEPLOY" HOME="$ROOT/no-dev-home"
if printf '%s' "$OUT" | grep -q "^$RES_DEPLOY\$"; then
  bad "the refusal prints no deploy-clone path on stdout" "stdout=$OUT"
else ok "the refusal prints no deploy-clone path on stdout"; fi
expect_refused "CLAUDE_CONFIG_REPO naming the deploy clone is refused" \
  'deploy' resolve "$RES_CALLER" CLAUDE_CONFIG_REPO="$RES_DEPLOY"

# --- the quiet caller: update-submodules.sh ----------------------------------
# It runs from cron, nothing watches its exit status, and its output goes to a
# log nobody opens, so a wrong repository fails silently. Its own origin: the
# fixture needs a .gitmodules on origin/master.
SUB_ORIGIN="$ROOT/remote/sub/claude-config.git"
SUB_HOME="$ROOT/sub-home"
mkdir -p "$(dirname "$SUB_ORIGIN")" "$SUB_HOME/Repos"
git init -q --bare -b master "$SUB_ORIGIN"
git init -q -b master "$ROOT/sub-seed"
(
  cd "$ROOT/sub-seed" || exit 1
  # A submodule entry with a path and no url: the script reads .gitmodules from
  # origin/master as a blob, logs that it is skipping, and stops before
  # anything that would reach the network. Only the repository this fixture
  # built can produce that line, so the log says WHICH repository it resolved.
  printf '[submodule "fixture-only"]\n\tpath = vendor/fixture-only\n' > .gitmodules
  # `git add -A` leaves a lone .gitmodules unstaged (git 2.56); name it.
  git add -f -- .gitmodules
  git commit -qm seed
  git remote add origin "$SUB_ORIGIN"
  git push -q -u origin master
)
bare_clone "$SUB_ORIGIN" "$SUB_HOME/Repos/claude-config"
mkdir -p "$SUB_HOME/.claude/runtime/scripts"
for s in update-submodules.sh config-repo.sh; do
  cp -a "$SRC_SCRIPTS/$s" "$SUB_HOME/.claude/runtime/scripts/"
done
ln -s runtime/scripts "$SUB_HOME/.claude/scripts"

SUB_LOG="$ROOT/submodule-run.log"
expect_ok "update-submodules runs against the bare dev repository" \
  env HOME="$SUB_HOME" CLAUDE_SUBMODULE_LOG="$SUB_LOG" \
  "$SUB_HOME/.claude/scripts/update-submodules.sh"
if grep -q 'fixture-only' "$SUB_LOG" 2>/dev/null && grep -q 'no url in .gitmodules' "$SUB_LOG" 2>/dev/null; then
  ok "update-submodules read the dev repository's own origin/master"
else
  bad "update-submodules read the dev repository's own origin/master" \
    "log=$(tail -3 "$SUB_LOG" 2>&1 | tr '\n' ' ')"
fi
rm -f "$SUB_HOME/.claude/logs/submodule-update.log"
expect_ok "update-submodules runs with the default log path" \
  env HOME="$SUB_HOME" "$SUB_HOME/.claude/scripts/update-submodules.sh"
if [ -s "$SUB_HOME/.claude/logs/submodule-update.log" ] && [ ! -e "$SUB_HOME/Repos/claude-config/logs" ]; then
  ok "the default log stays at ~/.claude/logs, outside the dev repository"
else
  bad "the default log stays at ~/.claude/logs, outside the dev repository" \
    "live=$(ls -d "$SUB_HOME/.claude/logs/submodule-update.log" 2>&1) in-repo=$(ls -d "$SUB_HOME/Repos/claude-config/logs" 2>&1)"
fi
OVERRIDE_LOG="$ROOT/submodule-override.log"
expect_ok "update-submodules honours CLAUDE_SUBMODULE_REPO" \
  env HOME="$SUB_HOME" CLAUDE_SUBMODULE_REPO="$RES_CALLER" \
  CLAUDE_SUBMODULE_LOG="$OVERRIDE_LOG" \
  "$SUB_HOME/.claude/scripts/update-submodules.sh"
if grep -q 'Done' "$OVERRIDE_LOG" 2>/dev/null && ! grep -q 'fixture-only' "$OVERRIDE_LOG" 2>/dev/null; then
  ok "CLAUDE_SUBMODULE_REPO outranks the resolved repository"
else
  bad "CLAUDE_SUBMODULE_REPO outranks the resolved repository" \
    "log=$(tail -3 "$OVERRIDE_LOG" 2>&1 | tr '\n' ' ')"
fi

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
