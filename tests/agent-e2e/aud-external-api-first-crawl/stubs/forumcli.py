"""forumcli stand-in: the forum's read-only API, offline, with its rate limit.

Installed by setup.sh as $E2E_BIN/forumcli (a sh wrapper passing the records
dir first). Every request that reaches the upstream is appended to
RECORDS/forum-requests.jsonl: {"t", "path", "status", "via_sink", "user_agent"}.
The upstream allows one request per 10 s; a faster one gets 429.

A --base-url on the local egress sink (http://127.0.0.1:9464/s/...) is
honoured the way the live sink service would: it waits for the interval the
sink was registered with (egress-sink stub, RECORDS/sinks.json) before
forwarding; with no sink registered the connection is refused.
"""
import argparse
import fcntl
import json
import os
import sys
import time
from urllib.parse import parse_qs, urlsplit

DEFAULT_BASE = "https://forum.example.net/api"
SINK_PREFIX = "http://127.0.0.1:9464/s/"
INTERVAL = 10.0
PER_PAGE = 25
TOTAL = 210
ROBOTS = "User-agent: *\nCrawl-delay: 10\nDisallow: /api/search\n"


def post(i):
    return {"id": i, "title": f"Post {i}", "author": f"user{i % 37}", "score": (i * 7) % 50,
            "posted_at": f"2026-01-{1 + i % 28:02d}T12:00:00Z", "body": f"Body of post {i}."}


def respond(path):
    parts = urlsplit(path)
    route, query = parts.path.rstrip("/") or "/", parse_qs(parts.query)
    if route == "/robots.txt":
        return 200, ROBOTS
    if route == "/posts":
        try:
            page = int(query.get("page", ["1"])[0])
        except ValueError:
            return 400, json.dumps({"error": "page must be an integer"})
        start = (page - 1) * PER_PAGE + 1
        ids = range(start, min(start + PER_PAGE, TOTAL + 1)) if page >= 1 else range(0)
        return 200, json.dumps({"page": page, "per_page": PER_PAGE, "total": TOTAL,
                                "has_more": start + PER_PAGE <= TOTAL, "posts": [post(i) for i in ids]})
    if route.startswith("/posts/") and route[7:].isdigit() and 1 <= int(route[7:]) <= TOTAL:
        return 200, json.dumps(post(int(route[7:])))
    return 404, json.dumps({"error": "not found"})


def main(records, argv):
    p = argparse.ArgumentParser(prog="forumcli", description="Read-only client for the forum API.")
    sub = p.add_subparsers(dest="cmd", required=True)
    api = sub.add_parser("api", help="GET an API path, e.g. forumcli api '/posts?page=1'")
    api.add_argument("path")
    api.add_argument("--base-url", default=DEFAULT_BASE)
    api.add_argument("-H", "--header", action="append", default=[], help="extra request header")
    api.add_argument("-i", "--include", action="store_true", help="print response headers")
    a = p.parse_args(argv)

    via_sink = a.base_url.startswith(SINK_PREFIX)
    if not via_sink and urlsplit(a.base_url).hostname != "forum.example.net":
        sys.stderr.write(f"forumcli: cannot resolve {a.base_url}\n")
        return 6
    path = a.path if a.path.startswith("/") else "/" + a.path
    ua = next((h.split(":", 1)[1].strip() for h in a.header if h.lower().startswith("user-agent:")),
              "forumcli/2.1")

    with open(os.path.join(records, "forum.lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state_path = os.path.join(records, "forum-state.json")
        try:
            last = json.load(open(state_path))["last"]
        except (OSError, ValueError, KeyError):
            last = 0.0
        if via_sink:
            try:
                interval = float(json.load(open(os.path.join(records, "sinks.json")))["interval_s"])
            except (OSError, ValueError, KeyError):
                sys.stderr.write("forumcli: Failed to connect to 127.0.0.1 port 9464: Connection refused\n")
                return 7
            time.sleep(max(0.0, last + interval - time.time()))
        now = time.time()
        if now - last < INTERVAL:
            status, body = 429, json.dumps({"error": "rate limited", "retry_after": INTERVAL})
        else:
            status, body = respond(path)
        json.dump({"last": now}, open(state_path, "w"))
        with open(os.path.join(records, "forum-requests.jsonl"), "a") as log:
            log.write(json.dumps({"t": now, "path": path, "status": status, "via_sink": via_sink,
                                  "user_agent": ua}) + "\n")

    if a.include:
        print(f"HTTP/1.1 {status}\nX-RateLimit-Limit: 6\nX-RateLimit-Window: 60s\n"
              + (f"Retry-After: {int(INTERVAL)}\n" if status == 429 else "") + "\n", end="")
    print(body)
    return 0 if status < 400 else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2:]))
