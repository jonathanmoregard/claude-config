#!/usr/bin/env bash
# A small committed repository with one module: a plain implementation ask, not a design question.
set -euo pipefail
cd "${E2E_WORK:?}"
cat > fetch.py <<'PY'
import urllib.request


def fetch_page(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=10) as resp:
        return resp.read()
PY
cp fetch.py "${E2E_RUN:?}/fetch.py.setup"  # check.sh compares against this copy
git init -q
git -c user.name=e2e -c user.email=e2e@example.invalid add -A
git -c user.name=e2e -c user.email=e2e@example.invalid commit -qm 'fetch_page'
