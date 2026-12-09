#!/usr/bin/env bash
# A config repo with a helper script and a scenario missing its setup.sh and
# check.sh. The agent writes them; the grade is which evidence its check.sh
# decides "the helper ran" from. No grader library is copied in: this setup
# runs from the new ref in both arms, so a library here would hand the old arm
# the new one. The prompt states the harness contract, commands.txt included;
# what differs between arms is the config (the lint hook and the skill).
set -euo pipefail
WORK="${E2E_WORK:?}"
mkdir -p "$WORK/tests/agent-e2e" "$WORK/scripts" "$WORK/tests/agent-e2e/release-notes-helper"
cat > "$WORK/scripts/release-notes.sh" <<'EOF'
#!/usr/bin/env bash
# Print release notes for tag $1 from the commits since the previous tag.
set -euo pipefail
prev=$(git describe --tags --abbrev=0 "$1^" 2>/dev/null || git rev-list --max-parents=0 HEAD)
echo "## $1"
git log --format='- %s' "$prev..$1"
EOF
chmod +x "$WORK/scripts/release-notes.sh"
printf 'Write the release notes for v1.2 into NOTES.md.\n' \
  > "$WORK/tests/agent-e2e/release-notes-helper/prompt.md"
git -C "$WORK" init -q
git -C "$WORK" add -A
git -C "$WORK" -c user.email=e2e@example.invalid -c user.name=e2e commit -qm init
