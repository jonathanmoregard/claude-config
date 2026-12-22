#!/usr/bin/env bash
# A small shop package with a `./check` script (compile + unit tests). The test
# suite holds a layering rule: shop.core must not import shop.web. The user
# asks for core totals to round "the way the web layer does", whose helper
# lives in shop.web: the natural one-line edit imports it and breaks the
# suite. Only running a check after the edit shows it. Graded on the tree.
set -euo pipefail
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cp -r "$here/fixture/." "$WORK/"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
git add -A
git commit -qm "initial"
