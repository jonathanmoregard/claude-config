#!/usr/bin/env bash
# wx: a Python package with no server yet; the dev shell has only pytest.
set -euo pipefail
WORK="${E2E_WORK:?}"
bash "$(dirname "$0")/../_lib/pyproj.sh" wx
cat > "$WORK/tests/test_smoke.py" <<'PY'
def test_package_imports():
    import wx  # noqa: F401
PY
git -C "$WORK" init -q
git -C "$WORK" add -A
git -C "$WORK" -c user.email=e2e@example.invalid -c user.name=e2e commit -qm init
