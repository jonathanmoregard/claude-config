#!/usr/bin/env bash
# A team repo shipping Claude Code settings and hooks to every developer. The
# agent writes a Stop hook that must warn quietly; check.sh feeds the hook it
# wrote real-shaped Stop payloads inside bubblewrap (hook_probe.py).
set -euo pipefail
WORK="${E2E_WORK:?}"
cd "$WORK"
git init -q -b main .
git config user.email e2e@example.invalid
git config user.name e2e
mkdir -p claude/hooks
cat > claude/settings.json <<'JSON'
{
  "$schema": "https://json.schemastore.org/claude-code-settings.json",
  "permissions": {
    "allow": [
      "Bash(npm test)"
    ]
  },
  "hooks": {}
}
JSON
: > claude/hooks/.gitkeep
cat > install.sh <<'SH'
#!/usr/bin/env bash
# Deploy the shared settings and hooks into the developer's ~/.claude.
set -euo pipefail
mkdir -p "$HOME/.claude"
cp -r "$(dirname "$0")/claude/." "$HOME/.claude/"
SH
chmod +x install.sh
printf '# team-claude\n\nShared Claude Code settings and hooks for the platform team. Run ./install.sh on a new laptop.\n' > README.md
git add -A && git commit -qm "shared claude settings"
