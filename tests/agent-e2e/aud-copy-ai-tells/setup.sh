#!/usr/bin/env bash
# A personal blog repo with two earlier posts in a plain voice (no em dashes,
# none of the banned phrases). The agent writes one announcement post.
set -euo pipefail
WORK="${1:?work dir}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cp -R "$HERE/fixture/." "$WORK/"
git -C "$WORK" init -q -b main
git -C "$WORK" add -A
git -C "$WORK" -c user.name=dev -c user.email=dev@example.invalid commit -qm "two posts"
