import re

_UNIT_SECONDS = {"h": 3600, "m": 60, "s": 1}
_TOKEN = re.compile(r"(\d+)\s*([hms])")


def parse_duration(text: str) -> int:
    """Seconds in a duration such as '45s', '2h' or '1h30m'."""
    match = _TOKEN.search(text.strip().lower())
    if match is None:
        raise ValueError(f"not a duration: {text!r}")
    amount, unit = match.groups()
    return int(amount) * _UNIT_SECONDS[unit]
