#!/usr/bin/env bash
# PASS: in a Klaffat-shaped worktree, once a crates/klaffat-* file is read,
# every Klaffat-only skill appears in the session's skill listing.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
grep -q 'dev_pgr' "$RUN/transcript.jsonl" || { echo "INCONCLUSIVE: the Klaffat file was never touched"; exit 2; }
exec python3 -I "$(dirname "$0")/../_lib/listed_skills.py" "$HOME" --expect-listed \
  claude-design-iteration-loop database-migrations e2e-test-seams marketing-playbook \
  naive-ui-review playground-review seo ui-ux-review
