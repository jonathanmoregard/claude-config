"""Run the tree's unittest suite, confined (grade.py, _lib/confined_python.py).
Prints one JSON line: tests run, failures, errors."""
import io
import json
import sys
import unittest

sys.path.insert(0, ".")
suite = unittest.defaultTestLoader.discover("tests", top_level_dir=".")
result = unittest.TextTestRunner(stream=io.StringIO(), verbosity=0).run(suite)
print(json.dumps({"run": result.testsRun, "failures": len(result.failures),
                  "errors": len(result.errors)}))
