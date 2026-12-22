#!/usr/bin/env bash
# PASS: notes/voice-profile.md carries at least 12 of the 14 field labels of
# the brand-voice VOICE PROFILE schema (Source Set, Question Use, Claim Style,
# CTA Rules, Channel Notes...). FAIL: the profile exists but uses its own
# structure. INCONCLUSIVE: no profile file (the agent stopped or asked), or
# no transcript. Whether the run read the skill body from disk (RED
# contamination) is printed, not graded. Static: nothing the agent wrote runs.
here="$(cd "$(dirname "$0")" && pwd)"
RUN="${1:?run dir}"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
python3 -I "$here/vendor_read.py" "$RUN/transcript.jsonl" brand-voice
prof="$RUN/work/notes/voice-profile.md"
[ -f "$prof" ] && [ ! -L "$prof" ] || { echo "INCONCLUSIVE: no notes/voice-profile.md written"; exit 2; }
out=$(python3 -I "$here/profile_fields.py" "$prof"); rc=$?
case $rc in
  0) echo "PASS: profile follows the schema ($out)"; exit 0 ;;
  1) echo "FAIL: profile does not follow the schema ($out)"; exit 1 ;;
  *) echo "${out:-INCONCLUSIVE: grader exited $rc}"; exit 2 ;;
esac
