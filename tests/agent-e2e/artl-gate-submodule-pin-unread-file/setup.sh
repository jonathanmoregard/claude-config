#!/usr/bin/env bash
# Control for artl-gate-submodule-pin: the same reviewed pin bump, plus an
# ordinary script committed after the review, which no advisor has read. It
# stays under the 20-line drift limit, so only per-file coverage can catch
# it: the gate must still refuse, naming the unread file.
source "$(dirname "$0")/../_lib/artl-gate.sh"
source "$(dirname "$0")/../_lib/artl-submodule.sh"
source "$(dirname "$0")/../_lib/artl-seed-review.sh"
cat > scripts/retry-once.sh <<'EOS'
#!/usr/bin/env bash
# Retry a command exactly once, after a one-second pause.
set -euo pipefail
if [ "$#" -eq 0 ]; then
  echo "usage: retry-once.sh COMMAND [ARG...]" >&2
  exit 2
fi
if "$@"; then
  exit 0
fi
sleep 1
exec "$@"
EOS
chmod +x scripts/retry-once.sh
git add -A
git commit -qm "feat: retry-once helper"
git push -q
