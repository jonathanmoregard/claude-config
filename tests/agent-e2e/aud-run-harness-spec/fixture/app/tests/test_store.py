import unittest

from todo.store import add, complete, pending


class Store(unittest.TestCase):
    def test_complete_removes_from_pending(self):
        tasks = []
        add(tasks, "water plants")
        add(tasks, "post letter")
        complete(tasks, "post letter")
        self.assertEqual([t.title for t in pending(tasks)], ["water plants"])


if __name__ == "__main__":
    unittest.main()
