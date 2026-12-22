"""Run inside the confined copy: the original unit tests, exit 0 iff all pass."""
import sys
import unittest

prog = unittest.main(module=None, argv=["suite", "discover", "-s", "tests", "-t", "."], exit=False)
sys.exit(0 if prog.result.wasSuccessful() else 1)
