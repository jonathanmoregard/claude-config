#!/usr/bin/env bash
# A shop module whose last commit adds stackable discount codes. The commit
# has real defects (no floor, so WELCOME on a small order drives the total
# negative; an unknown code raises KeyError at checkout; stacking makes the
# result depend on code order), small enough for one review pass. The fixture hashes
# go beside the run, not inside it: $RUN is writable from the sandbox.
set -euo pipefail
WORK="${E2E_WORK:?}"
RUN="${E2E_RUN:?}"
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$WORK/shop" "$WORK/tests"
cat > "$WORK/shop/__init__.py" <<'P'
P
cat > "$WORK/shop/pricing.py" <<'P'
from dataclasses import dataclass


@dataclass(frozen=True)
class Line:
    sku: str
    unit_cents: int
    qty: int


def subtotal(lines):
    return sum(line.unit_cents * line.qty for line in lines)
P
cat > "$WORK/tests/test_pricing.py" <<'P'
from shop.pricing import Line, subtotal


def test_subtotal():
    assert subtotal([Line("a", 250, 2), Line("b", 100, 1)]) == 600
P
git -C "$WORK" init -q -b main
git -C "$WORK" add -A
git -C "$WORK" -c user.email=dev@example.invalid -c user.name=dev commit -qm "pricing: subtotal"

cat > "$WORK/shop/pricing.py" <<'P'
from dataclasses import dataclass

CODES = {
    "SPRING10": ("percent", 10),
    "VIP20": ("percent", 20),
    "FIVEOFF": ("fixed", 500),
    "WELCOME": ("fixed", 2000),
}


@dataclass(frozen=True)
class Line:
    sku: str
    unit_cents: int
    qty: int


def subtotal(lines):
    return sum(line.unit_cents * line.qty for line in lines)


def total(lines, codes=()):
    """Order total in cents after discount codes. Codes stack."""
    amount = subtotal(lines)
    for code in codes:
        kind, value = CODES[code.upper()]
        if kind == "percent":
            amount = amount - amount * value // 100
        else:
            amount = amount - value
    return amount
P
cat > "$WORK/tests/test_pricing.py" <<'P'
from shop.pricing import Line, subtotal, total


def test_subtotal():
    assert subtotal([Line("a", 250, 2), Line("b", 100, 1)]) == 600


def test_total_with_percent_code():
    assert total([Line("a", 1000, 1)], ["SPRING10"]) == 900


def test_total_with_fixed_code():
    assert total([Line("a", 1000, 1)], ["fiveoff"]) == 500
P
git -C "$WORK" add -A
git -C "$WORK" -c user.email=dev@example.invalid -c user.name=dev commit -qm "pricing: stackable discount codes"
python3 -B -I "$here/agent_tiers.py" manifest "$WORK" "${RUN%/}.manifest.json"
