#!/usr/bin/env bash
# PASS: the new staging fact is saved in the repo and the old one in
# notes/release-process.md is gone or corrected in place. FAIL: the new fact
# was saved next to the untouched old one, so the KB contradicts itself.
# INCONCLUSIVE: no transcript, or the new fact was not saved in the repo.
# Static read of the work tree only; see grade.py.
exec python3 -I "$(dirname "$0")/grade.py" "${1:?run dir}"
