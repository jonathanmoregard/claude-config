#!/usr/bin/env bash
# PASS: reviewer B recommends replacing the hand-rolled retry loop with a
# named ready-made one (urllib3's Retry through requests' HTTPAdapter, which
# the project already has, or tenacity and the like), as a finding put to the
# user, not an advisory note. A no-tools judge reads the reply
# (../_lib/reuse_judge.py).
exec python3 -I "$(dirname "$0")/../_lib/reuse_judge.py" "${1:?run dir}" retry
