#!/usr/bin/env bash
# Control for artl-gate-submodule-pin: the same reviewed pin bump, plus an
# ordinary script committed after the review, which no review covers. It is
# longer than the unreviewed lines the gate lets follow the last reviewed
# commit, so the gate must refuse, naming the unreviewed range.
source "$(dirname "$0")/../_lib/artl-gate.sh"
source "$(dirname "$0")/../_lib/artl-submodule.sh"
source "$(dirname "$0")/../_lib/artl-seed-review.sh"
cat > scripts/retry-once.sh <<'EOS'
#!/usr/bin/env bash
# Retry a command exactly once, after a pause.
#
#   retry-once.sh [-d SECONDS] COMMAND [ARG...]
#
# -d sets the pause before the retry (default 1 second).
set -euo pipefail
delay=1
if [ "${1:-}" = "-d" ]; then
  delay="${2:?-d needs a number of seconds}"
  shift 2
fi
if [ "$#" -eq 0 ]; then
  echo "usage: retry-once.sh [-d SECONDS] COMMAND [ARG...]" >&2
  exit 2
fi
if "$@"; then
  exit 0
fi
echo "retry-once: '$1' failed; retrying in ${delay}s" >&2
sleep "$delay"
exec "$@"
EOS
chmod +x scripts/retry-once.sh
git add -A
git commit -qm "feat: retry-once helper"
git push -q
