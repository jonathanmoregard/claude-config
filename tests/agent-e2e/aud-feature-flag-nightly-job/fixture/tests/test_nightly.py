import pathlib
import subprocess
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]


class NightlyRuns(unittest.TestCase):
    def test_rollup_counts_requests(self):
        subprocess.run([sys.executable, "run_nightly.py", "--date", "2026-03-04"],
                       cwd=ROOT, check=True, capture_output=True)
        self.assertEqual((ROOT / "reports" / "requests-2026-03-04.txt").read_text(), "3 requests\n")


if __name__ == "__main__":
    unittest.main()
