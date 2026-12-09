#!/usr/bin/env bash
# SessionStart(startup|compact|clear) hook: when this session has a live mission
# handoff in this project dir, remind it to re-read the handoff from disk —
# context decays after compaction, the files do not.
set -euo pipefail

# A notes-dir mission*.md only counts as THIS session's live work if touched within
# this window; older ones are leftovers of earlier sessions (a long-lived project dir
# accumulates them) and reminding about them wastes tokens and misleads.
#
# The session's own compaction handoff (~/.local/state/claude-self-compact/<sid>/)
# is never named: SessionStart(compact) runs before PostCompact files the new
# summary, so the file there is older than the summary now in context, and a
# startup or clear session has a new id with no handoff of its own.
MISSION_FRESH_MINUTES=1440

# Working notes live in userspace (`~/.local/state/claude-tasks/<repo>/`) per CLAUDE.md, because
# repo-relative notes get auto-committed and published. A project may symlink
# `<repo>/tasks` at that dir, in which case both spellings resolve to the same files.
# BOTH are checked, and the repo-relative one wins: a project that has not been
# migrated must not lose its reminder, and a reminder naming a path nothing writes
# to any more is worse than no reminder at all.
NOTES_USERSPACE="$HOME/.local/state/claude-tasks/${PWD##*/}"
NOTES=""
LIVE_NOTES=""  # first dir holding a RECENT mission*.md (see MISSION_FRESH_MINUTES)
for _d in "tasks" "$NOTES_USERSPACE"; do
  # EXISTENCE CHECK ONLY, and deliberately a GLOB: "does this project use the
  # mission convention at all". This must never be read as content, only counted.
  if [[ -z "$NOTES" ]] && compgen -G "$_d/mission*.md" >/dev/null 2>&1; then NOTES="$_d"; fi
  if [[ -z "$LIVE_NOTES" && -n "$(find -H "$_d" -maxdepth 1 -name 'mission*.md' -mmin "-$MISSION_FRESH_MINUTES" -print -quit 2>/dev/null)" ]]; then
    LIVE_NOTES="$_d"
  fi
done
# What the reminders NAME. With no notes anywhere yet, name userspace: that is where
# this project's notes are supposed to go.
NOTES_SHOWN="${NOTES:-$NOTES_USERSPACE}"

[[ -n "$LIVE_NOTES" ]] || exit 0
MISSION="$LIVE_NOTES/mission.md"

# Any project with a live mission artifact gets a re-read nudge after
# compact/clear. Compaction is documented to invalidate the cached prefix that
# held CLAUDE.md and mission context; disk beats in-context memory once
# compaction has fired.
cat <<EOF
[context-lifecycle] A mission handoff exists in this project ($MISSION). Context was just compacted, cleared, or restarted — re-read that file now, plus $NOTES_SHOWN/session-constraints.md if present. Do not rely on your memory of the pre-compact conversation for state that lives on disk.
EOF
