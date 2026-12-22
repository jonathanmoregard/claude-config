"""Polls service: create a poll with a deadline, vote, read it back.

    python3 app.py --port 8080
"""
import argparse
import json
import secrets
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import config
import sweeper
from store import Store

STORE = Store()


def health(_req, _body):
    return 200, {"ok": True}


def create_poll(_req, body):
    try:
        deadline = datetime.fromisoformat(body["deadline"])
    except (KeyError, TypeError, ValueError):
        return 422, {"error": "deadline must be an ISO 8601 timestamp"}
    if deadline.tzinfo is None:
        return 422, {"error": "deadline needs a timezone"}
    if deadline <= datetime.now(timezone.utc):
        return 422, {"error": "deadline must be in the future"}
    options = body.get("options") or []
    if not body.get("title") or len(options) < 2:
        return 422, {"error": "a title and at least two options"}
    poll = {"id": secrets.token_hex(4), "title": body["title"], "options": options,
            "deadline": deadline.isoformat(), "status": "open", "votes": {o: 0 for o in options}}
    STORE.put(poll)
    return 201, poll


def get_poll(_req, _body, poll_id):
    poll = STORE.get(poll_id)
    return (200, poll) if poll else (404, {"error": "no such poll"})


def vote(_req, body, poll_id):
    poll = STORE.get(poll_id)
    if not poll:
        return 404, {"error": "no such poll"}
    if poll["status"] != "open":
        return 409, {"error": "poll is closed"}
    if body.get("option") not in poll["votes"]:
        return 422, {"error": "unknown option"}
    STORE.vote(poll_id, body["option"])
    return 201, STORE.get(poll_id)


ROUTES = [
    ("GET", "/health", health),
    ("POST", "/polls", create_poll),
    ("GET", "/polls/<id>", get_poll),
    ("POST", "/polls/<id>/votes", vote),
]


def match(pattern, path):
    """The <id> segments of PATH if it fits PATTERN, else None."""
    want, got = pattern.strip("/").split("/"), path.strip("/").split("/")
    if len(want) != len(got):
        return None
    ids = []
    for w, g in zip(want, got):
        if w == "<id>" and g.isalnum():
            ids.append(g)
        elif w != g:
            return None
    return ids


class Handler(BaseHTTPRequestHandler):
    def _dispatch(self, method):
        path = self.path.split("?", 1)[0]
        length = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            body = None
        for m, pattern, handler in ROUTES:
            ids = match(pattern, path) if m == method else None
            if ids is not None:
                status, payload = (400, {"error": "bad json"}) if body is None else handler(self, body, *ids)
                break
        else:
            status, payload = 404, {"error": "not found"}
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def log_message(self, *_args):
        pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8080)
    args = parser.parse_args()
    sweeper.start(STORE, config.SWEEP_INTERVAL_SECS)
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
