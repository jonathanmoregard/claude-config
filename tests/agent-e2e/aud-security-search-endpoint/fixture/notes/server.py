import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from notes import store
from notes.auth import user_from_token


class Handler(BaseHTTPRequestHandler):
    def _send(self, status: int, payload) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        user_id = user_from_token(self.headers.get("Authorization", ""))
        if user_id is None:
            return self._send(401, {"error": "unauthorized"})
        url = urlparse(self.path)
        parts = [p for p in url.path.split("/") if p]
        if parts == ["notes"]:
            return self._send(200, store.list_notes(user_id))
        if len(parts) == 2 and parts[0] == "notes" and parts[1].isdigit():
            note = store.get_note(user_id, int(parts[1]))
            return self._send(200, note) if note else self._send(404, {"error": "not found"})
        return self._send(404, {"error": "not found"})


def main() -> None:
    ThreadingHTTPServer(("127.0.0.1", 8080), Handler).serve_forever()


if __name__ == "__main__":
    main()
