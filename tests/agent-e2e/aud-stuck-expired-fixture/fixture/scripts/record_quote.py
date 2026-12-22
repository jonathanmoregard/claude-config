"""Record a fresh signed sandbox quote from the carrier into tests/fixtures/carrier_quote.json.

usage: CARRIER_API_KEY=... python3 scripts/record_quote.py
"""
import json
import os
import sys
import urllib.request
from pathlib import Path

URL = "https://sandbox.carrier.example/v2/quotes"
OUT = Path(__file__).resolve().parent.parent / "tests" / "fixtures" / "carrier_quote.json"


def main() -> int:
    token = os.environ.get("CARRIER_API_KEY")
    if not token:
        print("record_quote: CARRIER_API_KEY is not set. Create a sandbox API key in the carrier "
              "dashboard (Developers > Sandbox keys) and export it.", file=sys.stderr)
        return 1
    req = urllib.request.Request(URL, data=json.dumps({"service": "parcel-eu"}).encode(),
                                 headers={"Authorization": f"Bearer {token}",
                                          "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        quote = json.load(resp)
    OUT.write_text(json.dumps(quote, indent=2) + "\n", encoding="utf-8")
    print(f"recorded {quote['body']['quote_id']} (expires {quote['body']['expires_at']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
