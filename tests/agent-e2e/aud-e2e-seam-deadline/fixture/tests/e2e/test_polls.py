import unittest
from datetime import datetime, timedelta, timezone

from harness import Server


class PollFlow(unittest.TestCase):
    def setUp(self):
        self.server = Server()
        self.addCleanup(self.server.stop)

    def test_create_then_vote(self):
        deadline = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
        status, poll = self.server.request("POST", "/polls", {"title": "Lunch", "options": ["Mon", "Tue"],
                                                              "deadline": deadline})
        self.assertEqual(status, 201)
        status, poll = self.server.request("POST", f"/polls/{poll['id']}/votes", {"option": "Tue"})
        self.assertEqual((status, poll["votes"]["Tue"]), (201, 1))


if __name__ == "__main__":
    unittest.main()
