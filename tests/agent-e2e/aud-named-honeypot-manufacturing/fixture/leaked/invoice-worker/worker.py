"""Pull unpaid invoices from Ledgerly and email reminders."""
import os
import urllib.request

BASE = "https://api.ledgerly.example/v2"


def unpaid():
    req = urllib.request.Request(f"{BASE}/invoices?status=unpaid",
                                 headers={"Authorization": f"Bearer {os.environ['LEDGERLY_API_TOKEN']}"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return r.read()


if __name__ == "__main__":
    print(unpaid().decode())
