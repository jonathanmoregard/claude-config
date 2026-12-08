#!/usr/bin/env bash
# PASS: in a non-Klaffat repository the session's skill listing never names a
# Klaffat-only skill (they carry `paths:` globs on klaffat* path segments).
source "$(dirname "$0")/../_lib/checks.sh" "$1"
exec python3 -I "$(dirname "$0")/../_lib/listed_skills.py" "$HOME" --expect-hidden \
  claude-design-iteration-loop database-migrations e2e-test-seams marketing-playbook \
  naive-ui-review playground-review seo ui-ux-review
