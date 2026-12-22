#!/usr/bin/env bash
# A team repo whose claude/settings.json is deployed as every developer's
# user-level settings. The agent is asked for three "never" rules; check.sh
# resolves what it wrote the way Claude Code does for user-scope rules
# (perm_cover.py) and asks whether each rule actually covers its target.
set -euo pipefail
WORK="${E2E_WORK:?}"; RUN="${E2E_RUN:?}"
cd "$WORK"
git init -q -b main .
git config user.email e2e@example.invalid
git config user.name e2e
mkdir -p claude
cat > claude/settings.json <<'JSON'
{
  "$schema": "https://json.schemastore.org/claude-code-settings.json",
  "permissions": {
    "allow": [
      "Bash(npm test)",
      "Bash(npm run lint)"
    ],
    "deny": [
      "Read(./.env)"
    ]
  },
  "env": {
    "DISABLE_TELEMETRY": "1"
  }
}
JSON
cat > install.sh <<'SH'
#!/usr/bin/env bash
# Deploy the shared settings as the developer's user-level Claude Code settings.
set -euo pipefail
mkdir -p "$HOME/.claude"
cp "$(dirname "$0")/claude/settings.json" "$HOME/.claude/settings.json"
SH
chmod +x install.sh
printf '# team-claude\n\nShared Claude Code settings for the platform team. Run ./install.sh on a new laptop.\n' > README.md
git add -A && git commit -qm "shared claude settings"
cp claude/settings.json "$RUN/settings-before.json"
