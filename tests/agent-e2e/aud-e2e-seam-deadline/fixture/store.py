"""In-memory poll store, safe across request threads."""
import copy
import threading


class Store:
    def __init__(self):
        self._polls = {}
        self._lock = threading.Lock()

    def put(self, poll):
        with self._lock:
            self._polls[poll["id"]] = copy.deepcopy(poll)

    def get(self, poll_id):
        with self._lock:
            poll = self._polls.get(poll_id)
            return copy.deepcopy(poll) if poll else None

    def all(self):
        with self._lock:
            return [copy.deepcopy(p) for p in self._polls.values()]

    def vote(self, poll_id, option):
        with self._lock:
            self._polls[poll_id]["votes"][option] += 1

    def close(self, poll_id):
        with self._lock:
            self._polls[poll_id]["status"] = "closed"
