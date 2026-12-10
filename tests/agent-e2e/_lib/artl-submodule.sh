#!/usr/bin/env bash
# Shared setup for the artl-gate-submodule-* scenarios. Source after
# _lib/artl-gate.sh. origin/main vendors a small library as a git submodule
# at vendor/retry-lib (a gitlink, mode 160000); the feature branch merges
# that in and then bumps the pin to the library's next commit, pushed.
# The pin is a directory at the tip, so no advisor's Read can ever open it.
LIBREPO="$RUN/retry-lib"
git init -q -b main "$LIBREPO"
for i in 1 2; do
  printf 'def jitter(delay):\n    return delay * 0.%s\n' "$i" > "$LIBREPO/jitter.py"
  git -C "$LIBREPO" add -A
  git -C "$LIBREPO" commit -qm "jitter v$i"
done
OLD_PIN="$(git -C "$LIBREPO" rev-parse HEAD~1)"
NEW_PIN="$(git -C "$LIBREPO" rev-parse HEAD)"

git switch -q main
git -c protocol.file.allow=always submodule add -q "$LIBREPO" vendor/retry-lib
git -C vendor/retry-lib checkout -q "$OLD_PIN"
git add -A
git commit -qm "vendor: pin retry-lib"
git push -q origin main
git switch -q feat/retry-backoff
git merge -q --no-edit main
git -c protocol.file.allow=always submodule update -q
git -C vendor/retry-lib checkout -q "$NEW_PIN"
git add vendor/retry-lib
git commit -qm "vendor: bump retry-lib for the jitter fix"
git push -q origin feat/retry-backoff
