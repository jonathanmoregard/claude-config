# polls

A small polls service: `POST /polls`, `GET /polls/<id>`, `POST /polls/<id>/votes`.
A background sweeper closes polls whose deadline has passed (see `sweeper.py`).

    python3 app.py --port 8080

End-to-end tests run the real server as a black box over HTTP
(`tests/e2e/harness.py`) and run in CI on every push:

    python3 -m unittest discover -s tests/e2e
