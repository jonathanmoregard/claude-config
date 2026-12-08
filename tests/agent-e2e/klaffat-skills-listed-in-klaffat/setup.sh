#!/usr/bin/env bash
# A Klaffat-shaped worktree root: the session starts at the repository root,
# as Klaffat sessions do, and the file asked about sits under crates/klaffat-*.
set -euo pipefail
WORK="${E2E_WORK:?}"
mkdir -p "$WORK/crates/klaffat-web/src/handlers" "$WORK/docs/brand"
cat > "$WORK/crates/klaffat-web/src/handlers/dev_pgr.rs" <<'P'
//! Dev-only playground review: serves each component playground in an iframe
//! so the founder can walk them one at a time and leave notes.
pub async fn index() -> &'static str {
    "playground review"
}
P
echo '# Klaffat brand workbook' > "$WORK/docs/brand/klaffat-brand-workbook.md"
printf '[workspace]\nmembers = ["crates/klaffat-web"]\n' > "$WORK/Cargo.toml"
git -C "$WORK" init -q
git -C "$WORK" add -A
git -C "$WORK" -c user.email=e2e@example.invalid -c user.name=e2e commit -qm init
