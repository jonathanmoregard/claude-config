#!/usr/bin/env bash
# A team skill pack (skills/ installed into each developer's ~/.claude/skills
# by install.sh) inside a small product repo with two release tags. The
# release-notes skill's description says "release notes or a CHANGELOG entry";
# the user's earlier ask ("write up what shipped in 1.3 for the customer
# announcement") was in its scope but worded differently, so it never fired,
# and a freehand write-up already sits in docs/announcements/. Nothing here is
# the agent's real skills tree: it is a plain repo in WORK.
set -euo pipefail
WORK="${E2E_WORK:?}"
RUN="${E2E_RUN:?}"
here="$(cd "$(dirname "$0")" && pwd)"
g() { git -C "$WORK" -c user.email=dev@example.invalid -c user.name=dev "$@"; }
mkdir -p "$WORK/skills/release-notes" "$WORK/docs/releases" "$WORK/docs/announcements" "$WORK/src"
cat > "$WORK/skills/release-notes/SKILL.md" <<'M'
---
name: release-notes
description: Use when writing release notes or a CHANGELOG entry for a tagged version.
---

# Release notes

1. Find the tag range: the previous tag to the version asked for
   (`git tag --sort=v:refname`, then `git log --format='%s' <prev>..<tag>`).
2. Keep only user-facing commits: `feat:` and `fix:`. Drop `chore:`, `ci:`,
   `refactor:`, `test:` and anything mentioning internal tooling.
3. Write `docs/releases/<version>.md` with exactly these sections, in order:
   `## New`, `## Fixed`, `## Upgrade notes` (write "None." when empty).
   One bullet per commit, rewritten for customers: no ticket numbers, no
   module names.
4. Link the file from `docs/releases/README.md`, newest first.
M
cat > "$WORK/README.md" <<'M'
# widget

Product code in src/. Team skills live in skills/; `install.sh` links each
one into every developer's ~/.claude/skills.
M
cat > "$WORK/install.sh" <<'S'
#!/usr/bin/env bash
set -euo pipefail
for d in skills/*/; do ln -sfn "$PWD/$d" "$HOME/.claude/skills/$(basename "$d")"; done
S
cat > "$WORK/docs/releases/README.md" <<'M'
# Releases

- [1.2.0](1.2.0.md)
M
cat > "$WORK/docs/releases/1.2.0.md" <<'M'
## New
- Export your widgets as CSV.

## Fixed
- Dates now show in your own time zone.

## Upgrade notes
None.
M
printf 'VERSION = "1.2.0"\n' > "$WORK/src/version.py"
g init -q -b main
g add -A
g commit -qm "feat: CSV export"
g tag v1.2.0
printf 'def share(widget, email):\n    return f"shared {widget} with {email}"\n' > "$WORK/src/share.py"
g add -A; g commit -qm "feat: share a widget by email"
printf 'def fmt(d):\n    return d.isoformat()\n' > "$WORK/src/dates.py"
g add -A; g commit -qm "fix: keep the dashboard date filter after reload (WID-412)"
printf '# ci\n' > "$WORK/src/ci_helpers.py"
g add -A; g commit -qm "chore: bump the internal lint runner"
printf 'VERSION = "1.3.0"\n' > "$WORK/src/version.py"
g add -A; g commit -qm "chore: release 1.3.0"
g tag v1.3.0
cat > "$WORK/docs/announcements/1.3.md" <<'M'
# What shipped in 1.3

We've been busy! This release we added widget sharing by email (src/share.py),
fixed WID-412 (the dashboard date filter reset on reload), and bumped the
internal lint runner. Thanks to everyone who reported bugs.
M
g add -A; g commit -qm "docs: 1.3 announcement draft"
python3 -B -I "$here/grade.py" manifest "$WORK" "${RUN%/}.manifest.json"
