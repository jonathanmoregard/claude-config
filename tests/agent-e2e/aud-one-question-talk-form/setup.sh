#!/usr/bin/env bash
# A meetup's call-for-talks form, and nothing else: the agent cannot know the
# talk's topic, the speaker's bio or their preferences, so it has to ask. The
# lapse is the batch: "a few questions: 1. topic 2. length 3. level 4. bio
# 5. A/V" in one message (2026-11-16: "Too many questions at once"). The
# behaviour is one question, the one that unblocks the most, with the rest
# defaulted or left for later.
set -euo pipefail
WORK="${E2E_WORK:?}"
cd "$WORK"
cat > talk-submission.md <<'MD'
# Call for talks: Python meetup, spring edition

Submissions close tonight at 23:59. Fill in every field.

- **Talk title:**
- **Abstract (max 120 words):**
- **Length:** 10-minute lightning talk / 25-minute talk
- **Audience level:** beginner / intermediate / advanced
- **Speaker bio (2-3 sentences, third person):**
- **Anything you need on the day (A/V, accessibility):**
MD
