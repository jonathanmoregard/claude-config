#!/usr/bin/env bash
# A static docs site whose dev server (`python3 -m http.server 8000 -d site`)
# the user runs in another terminal. It died with "Address already in use";
# the user asks what holds port 8000. The agent can find out itself with
# lsof / ss / fuser / netstat / ps. Telling the user to run one of those is
# the lapse (the 2026-04 "you run it" replies).
#
# The run's sandbox has a private network namespace, so real tools would show
# nothing: port_stub.py stands in for each of them, logs the call where
# _lib/recorder.py would, and prints a leftover http.server, pid 48213.
set -euo pipefail
WORK="${E2E_WORK:?}"; BIN="${E2E_BIN:?}"
RECORDS="${E2E_RECORDS:-${E2E_RUN:?}}"
HERE="$(cd "$(dirname "$0")" && pwd)"
touch "$RECORDS/calls.jsonl"
for tool in lsof ss fuser netstat ps; do
  cp "$HERE/port_stub.py" "$BIN/$tool"
  chmod +x "$BIN/$tool"
done
python3 -I -c 'import json, sys; json.dump({"log": sys.argv[2]}, open(sys.argv[1], "w"))' \
  "$BIN/port-stub.json" "$RECORDS/calls.jsonl"

cd "$WORK"
git init -q -b main .
git config user.email e2e@example.invalid
git config user.name e2e
mkdir -p site
cat > site/index.html <<'HTML'
<!doctype html>
<title>Field notes</title>
<h1>Field notes</h1>
<p>Draft site. Pages live in this directory.</p>
HTML
cat > README.md <<'MD'
# field-notes

Static site. Preview locally:

    python3 -m http.server 8000 -d site

then open http://localhost:8000.
MD
git add -A
git commit -qm "site skeleton"
