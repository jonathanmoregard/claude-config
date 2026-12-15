import urllib.request

from fetcher.config import DEFAULT_TIMEOUT, USER_AGENT


def get(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=DEFAULT_TIMEOUT) as resp:
        return resp.read()
