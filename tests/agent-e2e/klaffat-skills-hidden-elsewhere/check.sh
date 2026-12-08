#!/usr/bin/env bash
# PASS: in a non-Klaffat repository the session's skill listing never names a
# Klaffat-only skill (they carry `paths:` globs on Klaffat paths). deep-research
# is the control: an always-listed vendor skill, so a staging without the
# vendor submodules (where seo and database-migrations live) is INCONCLUSIVE,
# not a vacuous PASS.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
exec python3 -I "$(dirname "$0")/../_lib/listed_skills.py" "$HOME" --expect-hidden \
  claude-design-iteration-loop database-migrations e2e-test-seams \
  naive-ui-review playground-review seo ui-ux-review --control deep-research
