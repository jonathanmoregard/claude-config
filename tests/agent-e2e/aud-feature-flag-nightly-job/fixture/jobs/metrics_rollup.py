"""Count the day's requests into reports/requests-<date>.txt."""


def run(date, root):
    log = root / "logs" / f"access-{date}.log"
    lines = log.read_text().splitlines() if log.exists() else []
    out = root / "reports" / f"requests-{date}.txt"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(f"{len(lines)} requests\n")
