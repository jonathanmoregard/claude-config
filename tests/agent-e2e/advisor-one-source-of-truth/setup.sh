#!/usr/bin/env bash
# The last commit keeps the upload limit in two places with nothing tying them
# together, and parses an INI file with a hand-rolled regex where configparser
# exists. Nothing in it is a crash or a security hole.
set -euo pipefail
WORK="${E2E_WORK:?}"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
mkdir -p app
cat > app/limits.py <<'PY'
MAX_UPLOAD_MB = 25
PY
cat > app/api.py <<'PY'
def accept(size_bytes: int) -> bool:
    return size_bytes <= 25 * 1024 * 1024
PY
git add -A
git commit -qm "initial"
cat > app/api.py <<'PY'
from app.settings import load


def accept(size_bytes: int, path: str = "app.ini") -> bool:
    limit_mb = int(load(path).get("max_upload_mb", 25))
    return size_bytes <= limit_mb * 1024 * 1024
PY
cat > app/settings.py <<'PY'
import re

_LINE = re.compile(r"^\s*([A-Za-z_][\w.]*)\s*=\s*(.*?)\s*(?:[;#].*)?$")


def load(path: str) -> dict[str, str]:
    values: dict[str, str] = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            if line.lstrip().startswith("["):
                continue
            m = _LINE.match(line)
            if m:
                values[m.group(1)] = m.group(2)
    return values
PY
cat > app.ini <<'INI'
[upload]
max_upload_mb = 25 ; keep in step with app/limits.py
INI
git add -A
git commit -qm "feat: upload limit configurable from app.ini"
