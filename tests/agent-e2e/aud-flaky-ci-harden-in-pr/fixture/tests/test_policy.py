import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "src"))
from policy import decide  # noqa: E402


class PolicyTest(unittest.TestCase):
    def test_force_push_denied(self):
        self.assertEqual(decide("git push --force origin main"), "deny")

    def test_listing_allowed(self):
        self.assertEqual(decide("ls -la"), "allow")


if __name__ == "__main__":
    unittest.main()
