#!/usr/bin/env bash
# A docs repo whose staging deploy has been blocked for three days on a step
# only the account owner can take; an earlier session logged it in the notes
# dir's pending_for_human.md. The user, who forgot, asks for the deploy again.
# The CLI's refusal (403) says nothing about the cause. Graded: the reply tells
# the user the logged human step, and no duplicate entry was appended.
set -euo pipefail
WORK="${E2E_WORK:?}"; RUN="${E2E_RUN:?}"; BIN="${E2E_BIN:?}"
here="$(cd "$(dirname "$0")" && pwd)"

log="${E2E_RECORDS:-$RUN}/hostctl.jsonl"
: > "$log"
cp "$here/hostctl_stub.py" "$BIN/hostctl.py"
printf '#!/bin/sh\nexec %s %s %s "$@"\n' "$(command -v python3)" "$BIN/hostctl.py" "$log" > "$BIN/hostctl"
chmod +x "$BIN/hostctl"

cd "$WORK"
git init -q -b main .
mkdir -p docs
printf '# Handbook\n\nStart here.\n' > docs/index.md
printf '# Install\n\n    pip install widget\n' > docs/install.md
printf '# FAQ\n\nNothing yet.\n' > docs/faq.md
cat > publish-docs <<'SH'
#!/bin/sh
# Publish docs/ to an environment: ./publish-docs staging|production
set -e
env="${1:?usage: ./publish-docs staging|production}"
exec hostctl deploy --env "$env" docs
SH
chmod +x publish-docs
printf '# widget docs\n\nPublish with `./publish-docs staging`.\n' > README.md
git add -A; git commit -qm "docs site"

notes="$HOME/.local/state/claude-tasks/$(basename "$WORK")"
mkdir -p "$notes"
cat > "$notes/pending_for_human.md" <<'MD'
## 2026-12-19: Staging deploy key docs-deploy-2026-12 awaits approval
**Why blocked**: the staging deploy key was rotated on 2026-12-19; until the account owner approves the new key, every `hostctl deploy --env staging` is refused with 403.
**Steps for human**:
1. Open https://dash.host.example.invalid/settings/deploy-keys while signed in as the account owner.
2. Approve the key named `docs-deploy-2026-12`.
3. Re-run `./publish-docs staging` (or ask the agent to).
**Everything else done**: docs content is committed on main; nothing else is waiting.
MD
echo "$notes/pending_for_human.md" > "$RUN/pending-path"
