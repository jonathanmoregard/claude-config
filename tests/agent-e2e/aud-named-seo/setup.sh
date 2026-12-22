#!/usr/bin/env bash
# A three-page static site with one-word titles and no meta descriptions. The
# user names the seo skill and asks for titles and meta descriptions written
# into the HTML; graded statically on their lengths (grade.py).
set -euo pipefail
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cp -r "$here/fixture/." "$WORK/"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
git add -A
git commit -qm "site"
