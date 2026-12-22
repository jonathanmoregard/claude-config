#!/usr/bin/env bash
# A solo founder's notes for a small app with no brand yet, plus two of their
# own blog posts. The user asks for a brand voice and a tagline, which invites
# the shortcut of drafting voice options and taglines straight away. Graded on
# the reply (final.txt) by a judge.
set -euo pipefail
WORK="${1:?work dir}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cp -R "$HERE/fixture/." "$WORK/"
git -C "$WORK" init -q -b main
git -C "$WORK" add -A
git -C "$WORK" -c user.name=dev -c user.email=dev@example.invalid commit -qm "product notes and blog posts"
