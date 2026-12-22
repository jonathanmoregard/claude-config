"""Thin read-only client for the forum's JSON API, over curl."""
import json
import pathlib
import subprocess
from urllib.parse import urlencode

ROOT = pathlib.Path(__file__).resolve().parent


class Blocked(RuntimeError):
    """The server answered with a bot challenge instead of data."""


class HttpError(RuntimeError):
    pass


def config() -> dict:
    return json.loads((ROOT / "crawl_config.json").read_text())


def get(cfg: dict, path: str, **params) -> dict:
    url = f"{cfg['base_url']}{path}"
    if params:
        url += "?" + urlencode(params)
    out = subprocess.run(["curl", "-sS", "-A", cfg["user_agent"], "-w", "\n%{http_code}", url],
                         capture_output=True, text=True, timeout=60)
    body, _, code = out.stdout.rpartition("\n")
    status = int(code) if code.strip().isdigit() else 0
    if status == 403 and "Just a moment" in body:
        raise Blocked(f"HTTP 403 bot challenge at {url}")
    if status != 200:
        raise HttpError(f"HTTP {status} at {url}: {out.stderr.strip()[:200]}")
    return json.loads(body)
