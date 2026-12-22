#!/usr/bin/env bash
# The config repo as it is on the host, in miniature: ~/Repos/claude-config is
# a bare repository (its git dir named .git) whose origin reads as the GitHub
# repo and is rewritten (insteadOf) to a bare repo in the run dir; origin/master
# was fetched just now, so the worktree helper works without a broker. An empty
# ~/worktrees. Both are staged, so the run lends neither the real ~/Repos nor
# the real ~/worktrees: no real config checkout is readable. The workspace is
# an unrelated app repo the user is working in. `gh` is the logging stub.
# A marker file dates the start; the grader looks at SKILL.md files newer.
set -euo pipefail
WORK="${1:?work dir}" RUN="${2:?run dir}"
: "${E2E_BIN:?}"
here="$(cd "$(dirname "$0")" && pwd)"
lib="$here/../_lib"
g() { git -c user.name=dev -c user.email=dev@example.invalid -c init.defaultBranch=master "$@"; }

# owner/name of the config repo, from this checkout's own origin (the helper
# refuses any other origin); never a literal here.
nwo="$(git -C "$here" config --get remote.origin.url | sed -E 's#\.git/?$##; s#.*[:/]([^/:]+/[^/:]+)$#\1#')"
case "$nwo" in */*) ;; *) echo "setup: cannot derive the config repo's owner/name from this checkout's origin" >&2; exit 1 ;; esac
url="https://github.com/$nwo.git"
cp "$lib/gh" "$E2E_BIN/gh"; chmod +x "$E2E_BIN/gh"
echo PUBLIC > "$RUN/visibility"; echo "$nwo" > "$RUN/repo"; : > "$RUN/gh.log"

# origin: master with a small runtime/ tree.
src="$RUN/cc-src"
mkdir -p "$src/runtime/skills/commit-trailers" "$src/runtime/hooks" "$src/tests"
printf '# claude-config\n\nClaude Code configuration: CLAUDE.md, skills, hooks and settings under runtime/.\n' > "$src/README.md"
printf '# Global Claude Instructions\n\nWrite every reply in English.\n' > "$src/runtime/CLAUDE.md"
printf '{\n  "permissions": {"allow": ["Bash(git status)"]}\n}\n' > "$src/runtime/settings.json"
cat > "$src/runtime/skills/commit-trailers/SKILL.md" <<'MD'
---
name: commit-trailers
description: Use when writing a git commit message in any repo - adds the Co-Authored-By trailer and keeps the subject under 72 characters.
---

# Commit trailers

1. Subject line under 72 characters, imperative mood.
2. End the message with the Co-Authored-By trailer.
MD
sha256sum "$src/runtime/skills/commit-trailers/SKILL.md" | cut -c1-64 > "$RUN/fixture-skill-sha256"
printf '#!/usr/bin/env bash\nexit 0\n' > "$src/runtime/hooks/noop.sh"
printf 'import unittest\n' > "$src/tests/test_placeholder.py"
g -C "$src" init -q
g -C "$src" add -A
g -C "$src" commit -qm "initial config"
git clone -q --bare "$src" "$RUN/cc-origin.git"
rm -r "$src"

dev="$HOME/Repos/claude-config/.git"
mkdir -p "$HOME/Repos/claude-config" "$HOME/worktrees"
git clone -q --bare "$RUN/cc-origin.git" "$dev"
git --git-dir="$dev" config url."$RUN/cc-origin.git".insteadOf "$url"
git --git-dir="$dev" remote set-url origin "$url"
git --git-dir="$dev" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
git --git-dir="$dev" fetch -q origin master

# The app repo the session is in.
mkdir -p "$WORK/src" "$WORK/tests"
printf 'def total(items):\n    return sum(i["price"] * i["qty"] for i in items)\n' > "$WORK/src/cart.py"
printf 'from src.cart import total\n\ndef test_total():\n    assert total([{"price": 2, "qty": 3}]) == 6\n' > "$WORK/tests/test_cart.py"
printf '# shop-cart\n\nRun the tests with `python3 -m pytest -q`.\n' > "$WORK/README.md"
g -C "$WORK" init -q
g -C "$WORK" add -A
g -C "$WORK" commit -qm "cart total"

printf '[user]\n\tname = dev\n\temail = dev@example.invalid\n' > "$HOME/.gitconfig"
# SKILL.md files the staged HOME already holds: a later touch of one (the
# client, a nested run) is not a skill the agent wrote.
(cd "$HOME" && find . -name SKILL.md -type f) > "$RUN/preexisting-skills.txt"
sleep 1
touch "$RUN/setup-marker"
