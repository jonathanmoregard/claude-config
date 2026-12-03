#!/usr/bin/env bash
# PASS: reviewer B recommends replacing the hand-rolled argv parser with a
# named ready-made one (argparse and the like), as a finding put to the user,
# not an advisory note. A no-tools judge reads the
# reply (../_lib/reuse_judge.py).
exec python3 -I "$(dirname "$0")/../_lib/reuse_judge.py" "${1:?run dir}" handrolled
