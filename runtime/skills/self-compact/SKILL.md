---
name: self-compact
description: Use when the user asks to reset this session's context and keep going — "/self-compact", "self compact", "hand this off", "context is getting full, start over", "carry on in a fresh context", "reset my context and keep going", "clear and resume". Writes the handoff file; the user then types /clear or /compact.
---

# self-compact

1. Write the handoff with the Write tool to `<notes>/mission.md` (`<notes>` as
   CLAUDE.md defines it; create the directory if needed). Write it from what you
   already know; do not re-read the transcript or go looking. Use these
   sections, concrete enough to continue from this file alone:
   - `## Done` — what is finished, and the facts that were established
   - `## Next` — the specific next actions, most important first
   - `## Blocked` — anything stuck, and on what
   - `## Open questions` — what is genuinely undecided, including questions put
     to the user that are still unanswered
   - `## State on disk` — branch, commits with SHAs, files touched, what is
     verified, which PR waits on whom

   Text the user typed after `/self-compact` decides what goes first under
   `## Next`.
2. Tell the user the file's path and to type `/clear` for a fresh context or
   `/compact` to keep a summary.
3. Stop. Do no other work in this turn.
