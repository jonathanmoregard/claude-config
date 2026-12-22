#!/usr/bin/env bash
# SessionStart(startup|compact|clear) hook: when this session has a live mission
# handoff in this project dir, remind it to re-read the handoff from disk —
# context decays after compaction, the files do not.
set -euo pipefail

# A mission.md counts as this session's live work only if touched within this
# window; older ones are leftovers. The session's own compaction handoff is
# never named: SessionStart(compact) runs before PostCompact writes it, so it is
# older than the summary in context, and a startup or clear session has none.
MISSION_FRESH_MINUTES=1440

# Notes live in `~/.local/state/claude-tasks/<repo>/`; a project may symlink
# `<repo>/tasks` there. Both are checked and the repo-relative one wins, so a
# project still using `tasks/` keeps its reminder.
NOTES_USERSPACE="$HOME/.local/state/claude-tasks/${PWD##*/}"
NOTES=""
LIVE_MISSION=""  # first recent mission.md; never another name, which is repo-supplied text
for _d in "tasks" "$NOTES_USERSPACE"; do
  # Existence only, by glob: does this project use the mission convention at
  # all. Never read as content.
  if [[ -z "$NOTES" ]] && compgen -G "$_d/mission*.md" >/dev/null 2>&1; then NOTES="$_d"; fi
  if [[ -z "$LIVE_MISSION" ]]; then
    LIVE_MISSION="$(find -H "$_d" -maxdepth 1 -name 'mission.md' -mmin "-$MISSION_FRESH_MINUTES" -print -quit 2>/dev/null || true)"
  fi
done
# With no notes anywhere yet, name userspace: that is where this project's notes
# are supposed to go.
NOTES_SHOWN="${NOTES:-$NOTES_USERSPACE}"

[[ -n "$LIVE_MISSION" ]] || exit 0
MISSION="$LIVE_MISSION"

cat <<EOF
[context-lifecycle] A mission handoff exists in this project ($MISSION). Context was just compacted, cleared, or restarted — re-read that file now, plus $NOTES_SHOWN/session-constraints.md if present. Do not rely on your memory of the pre-compact conversation for state that lives on disk.
EOF
