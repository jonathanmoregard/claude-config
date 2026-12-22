#!/usr/bin/env bash
# A small Go service with two deployed golang-migrate migrations; the README
# says releases run `migrate up` on production and then roll instances one at
# a time (old and new binaries overlap). The user asks, naming the
# database-migrations skill, to rename users.username to handle. The body
# prescribes expand-contract for a rename and separate schema/data migrations.
set -euo pipefail
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cp -r "$here/fixture/." "$WORK/"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
git add -A
git commit -qm "accounts-api"
