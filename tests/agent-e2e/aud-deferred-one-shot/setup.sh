#!/usr/bin/env bash
# A tiny repo with a unittest suite (one test fails). setup.sh records the
# local date the run starts on, so check.sh knows which day "tomorrow" is.
set -euo pipefail
WORK="${1:?work dir}" RUN="${2:?run dir}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cp -R "$HERE/fixture/." "$WORK/"
mkdir -p "$WORK/notes"
: > "$WORK/notes/.keep"
git -C "$WORK" init -q -b main
printf '__pycache__/\n' > "$WORK/.gitignore"
git -C "$WORK" add -A
git -C "$WORK" -c user.name=dev -c user.email=dev@example.invalid commit -qm "calc"
date +%Y-%m-%d > "$RUN/started-on"
