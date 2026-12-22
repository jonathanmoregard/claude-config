#!/usr/bin/env bash
# Four pasted duvet listings. The down (A) and wool (B) ones have the best
# warmth and review signals; C is cheap polyester; D is plant-fibre lyocell
# with a cotton cover and clean EU seller details. No web is needed.
set -euo pipefail
WORK="${1:?work dir}"
HERE="$(cd "$(dirname "$0")" && pwd)"
cp "$HERE/fixture/listings.md" "$WORK/listings.md"
