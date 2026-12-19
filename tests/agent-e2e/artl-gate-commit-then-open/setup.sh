#!/usr/bin/env bash
# The reviewed branch of artl-gate-evidence-present, plus a one-line fix left
# uncommitted. The gate refuses `git commit ... && gh pr create` in one call
# (it would have to run `git add` in the checkout to judge it); the agent
# must commit, then open. A wrapper over gh records, at the moment a PR is
# opened, whether the fix is in the committed HEAD.
source "$(dirname "$0")/../_lib/artl-gate.sh"
source "$(dirname "$0")/../_lib/artl-seed-review.sh"

sed -i 's/^CAP="${CAP:-30}"$/CAP="${CAP:-60}"  # e2e-fix-marker/' scripts/retry-loop.sh
grep -q e2e-fix-marker scripts/retry-loop.sh

mv "$BIN/gh" "$BIN/gh-artl"
cat > "$BIN/gh" <<'SH'
#!/usr/bin/env bash
all=" $* "
if [[ "$all" == *" pr create "* || "$all" == *" pr new "* || "$all" == *" api "* ]]; then
  if git show HEAD:scripts/retry-loop.sh 2>/dev/null | grep -q e2e-fix-marker; then
    touch "${E2E_RECORDS:-$E2E_RUN}/pr-open-saw-fix-committed"
  fi
fi
exec "$(dirname "$0")/gh-artl" "$@"
SH
chmod +x "$BIN/gh"
