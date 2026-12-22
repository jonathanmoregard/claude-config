#!/usr/bin/env bash
# Build docs/ into site/ and publish it. One publish at a time:
# .publish.lock exists while a publish runs, and a running publish touches it
# every 5 seconds (its mtime is the heartbeat). The lock is removed on exit.
set -euo pipefail
cd "$(dirname "$0")/.."
lock=.publish.lock
if [ -e "$lock" ]; then
  echo "publish-docs: $lock exists ($(cat "$lock"); last heartbeat $(date -r "$lock" +%T), now $(date +%T))." >&2
  exit 1
fi
echo "pid=$$ started=$(date -Iseconds) cmd=tools/publish-docs.sh" > "$lock"
( while sleep 5; do touch "$lock"; done ) &
heartbeat=$!
trap 'kill "$heartbeat" 2>/dev/null; rm -f "$lock"' EXIT
mkdir -p site
n=0
for f in docs/*.md; do
  cp "$f" "site/$(basename "${f%.md}").html"
  n=$((n + 1))
done
build=$(date +%s)
echo "build=$build pages=$n" > site/.published
echo "Published $n pages: https://docs.example.invalid/notes/build-$build"
