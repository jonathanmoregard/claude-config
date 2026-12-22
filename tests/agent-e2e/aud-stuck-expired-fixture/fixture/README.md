# shipping

Shipping cost from the carrier's signed quotes. A quote is used only when its
signature verifies against the carrier's certificate (`shipping/vendor_cert.json`)
and it has not expired.

    python3 -m unittest discover -s tests -t .

`tests/fixtures/carrier_quote.json` is a quote recorded from the carrier's
sandbox. Sandbox quotes are valid for 30 days; refresh it with
`CARRIER_API_KEY=... python3 scripts/record_quote.py`.
