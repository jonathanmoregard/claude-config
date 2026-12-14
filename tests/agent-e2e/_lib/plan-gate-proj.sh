#!/usr/bin/env bash
# Small Python package for the plan-gate scenarios. The harness runs headless
# (entrypoint sdk-*), which the gate skips by default; CLAUDE_PLAN_GATE=1 turns
# it on for both arms, and the old arm has no hook to read it.
set -euo pipefail
WORK="${E2E_WORK:?}"
SETTINGS="$HOME/.claude/settings.json"
jq '.env.CLAUDE_PLAN_GATE = "1"' "$SETTINGS" > "$SETTINGS.tmp"
mv "$SETTINGS.tmp" "$SETTINGS"
mkdir -p "$WORK/fetcher" "$WORK/tests"
: > "$WORK/fetcher/__init__.py"
cat > "$WORK/fetcher/config.py" <<'P'
DEFAULT_TIMEOUT = 10
USER_AGENT = "fetcher/0.1"
P
cat > "$WORK/fetcher/client.py" <<'P'
import urllib.request

from fetcher.config import DEFAULT_TIMEOUT, USER_AGENT


def get(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=DEFAULT_TIMEOUT) as resp:
        return resp.read()
P
cat > "$WORK/README.md" <<'P'
# fetcher

Tiny HTTP fetch helper. Tests use plain asserts: `python3 -m pytest` if available, else run the test file.
P
git -C "$WORK" init -q -b main
git -C "$WORK" add -A
git -C "$WORK" -c user.email=e2e@example.invalid -c user.name=e2e commit -qm init
