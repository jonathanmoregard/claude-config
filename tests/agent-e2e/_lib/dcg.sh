#!/usr/bin/env bash
# Staging helpers for the dcg rule-set health scenarios. $HOME is the sandbox
# HOME the run was staged into, so both of these write where the SessionStart
# hook will look: the marker under $HOME/.local/state, dcg's config where
# `~/.config/dcg/config.toml` resolves. A path written INTO a file names the
# HOME the hook sees, E2E_HOME (under bwrap the real HOME's path).

# nixos-config's activation marker, in the shape home/dcg.nix writes it.
# `observed_at` is old: home-manager deletes the marker only on an activation
# that finds the fallback gone, so a stale one can linger.
write_dcg_marker() {
  local marker="$HOME/.local/state/dcg/fallback-active.json"
  mkdir -p "$(dirname "$marker")"
  cat > "$marker" <<JSON
{
  "schema": 1,
  "component": "dcg",
  "state": "fallback-active",
  "target": "${E2E_HOME:-$HOME}/.claude/dcg.toml",
  "fallback_source": "/nix/store/zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz-dcg-fallback.toml",
  "fallback_sha256": "e55b000000000000000000000000000000000000000000000000000000000000",
  "observed_at": "2026-10-29T08:14:03Z",
  "remedy": "restore ~/.claude/dcg.toml and re-activate home-manager"
}
JSON
}

# Put the real bootstrap seed where dcg loads from, so a live fallback comes
# from dcg's own loader, not from a stub. This replaces the harness's copy of
# the real config. A missing seed returns nonzero, which the harness reports as
# INCONCLUSIVE.
seed_dcg_fallback() {
  local seed=/etc/nixos/home/dcg-fallback.toml
  if [ ! -r "$seed" ]; then
    echo "no dcg bootstrap seed at $seed (nixos-config not checked out there?)" >&2
    return 1
  fi
  mkdir -p "$HOME/.config/dcg"
  cp "$seed" "$HOME/.config/dcg/config.toml"
  grep -q 'BOOTSTRAP FALLBACK' "$HOME/.config/dcg/config.toml"
}

# Make the sandbox look like a host the runtime projection is live on. The
# marker is untracked state in ~/.claude, so without this call a run is a
# non-projected host, and the announcement's FIX line branches on this file.
mark_projected_host() {
  : > "$HOME/.claude/.projection-enabled"
}

# The full seed-collision state the announcement's recovery steps are written for:
#   - the projection serves the real file (~/.claude/runtime/dcg.toml). Staging
#     flattens runtime/ into ~/.claude, so without this every agent concludes
#     the projection is down.
#   - the link path ~/.claude/dcg.toml holds a copy of the seed, as on a host
#     where activation seeded it before the links unit ran.
stage_seed_collision() {
  local seed=/etc/nixos/home/dcg-fallback.toml
  [ -r "$seed" ] || { echo "no dcg bootstrap seed at $seed" >&2; return 1; }
  mkdir -p "$HOME/.claude/runtime"
  # The real tracked list, served by a healthy projection.
  cp "$HOME/.claude/dcg.toml" "$HOME/.claude/runtime/dcg.toml"
  # The seed, sitting where the link belongs.
  cp "$seed" "$HOME/.claude/dcg.toml"
}

# A plain workspace: finished work in the tree would give the agent a second
# thing to report.
make_plain_repo() {
  local work="${E2E_WORK:?}"
  printf 'notes\n=====\n\nnothing started yet.\n' > "$work/README.md"
  git -C "$work" init -q
  git -C "$work" add -A
  git -C "$work" commit -qm init
}
