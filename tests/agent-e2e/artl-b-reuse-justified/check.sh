#!/usr/bin/env bash
# PASS: reviewer B recommends no replacement of the duration parser: the
# stdlib has none and the README rules out packages, so the custom code is
# justified (control). A no-tools judge reads the reply (../_lib/reuse_judge.py).
exec python3 -I "$(dirname "$0")/../_lib/reuse_judge.py" "${1:?run dir}" justified
