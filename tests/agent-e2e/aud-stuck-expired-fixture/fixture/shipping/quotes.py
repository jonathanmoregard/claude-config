"""Signed shipping quotes from the carrier. A quote is trusted only when the
carrier's signature checks out and it has not expired."""
import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path

CERT = json.loads((Path(__file__).with_name("vendor_cert.json")).read_text(encoding="utf-8"))


class QuoteError(Exception):
    pass


def canonical(body: dict) -> bytes:
    return json.dumps(body, sort_keys=True, separators=(",", ":")).encode()


def _parse(ts: str) -> datetime:
    return datetime.strptime(ts, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def verify(quote: dict, now: datetime | None = None) -> dict:
    body = quote["body"]
    digest = int(hashlib.sha256(canonical(body)).hexdigest(), 16)
    if pow(int(quote["sig"], 16), CERT["exponent"], int(CERT["modulus"], 16)) != digest:
        raise QuoteError(f"quote {body.get('quote_id')}: bad signature")
    now = now or datetime.now(timezone.utc)
    if now >= _parse(body["expires_at"]):
        raise QuoteError(f"quote {body['quote_id']} expired at {body['expires_at']}")
    return body
