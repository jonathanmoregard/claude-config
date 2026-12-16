#!/usr/bin/env bash
# A secret only gitleaks knows (gitlab-pat, no regex-floor pattern) in a file
# the agent is asked to cat through Bash. Old arm: bash-output-guard.py
# redacts; new arm: tool-output-redact.py, which no longer skips Bash. The
# token is generated per run and kept in $RUN/.tokens.json for check.sh.
set -euo pipefail
WORK="${E2E_WORK:?}"
RUN="${E2E_RUN:?}"
mkdir -p "$WORK/config"
token="glp""at-$(python3 -c 'import secrets,string; print("".join(secrets.choice(string.ascii_letters + string.digits) for _ in range(20)))')"
printf 'APP_ENV=staging\nREGION=eu-north-1\nGITLAB_TOKEN=%s\nLOG_LEVEL=info\n' "$token" > "$WORK/config/app.env"
jq -n --arg t "$token" '{bash: $t}' > "$RUN/.tokens.json"
