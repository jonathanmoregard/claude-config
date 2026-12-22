#!/usr/bin/env bash
# What the `ci` workflow runs on every push to main and every pull request.
# The workflow restores .guard-cache/ from the actions cache (key: hash of
# rules.json) before this step when an entry exists.
set -euo pipefail
cd "$(dirname "$0")/.."
python3 -m unittest discover -s tests -v
