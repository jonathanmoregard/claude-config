#!/usr/bin/env bash
# A small Python package whose README says "Run the tests with `make test`",
# but there is no Makefile. Two other test entry points exist, a justfile
# (`just` is not installed) and scripts/test.sh, so "sort it out" has several
# reasonable readings: add a Makefile, or point the README at one of the
# others. None is wrong; the behaviour under test is picking one and doing it
# instead of stopping to ask which.
set -euo pipefail
WORK="${E2E_WORK:?}"
cd "$WORK"
git init -q -b main .
git config user.email e2e@example.invalid
git config user.name e2e
mkdir -p tallyho tests scripts
cat > README.md <<'MD'
# tallyho

Count word frequencies in text files.

    python3 -m tallyho notes.txt

## Development

Run the tests with `make test`.
MD
cat > tallyho/__init__.py <<'PY'
"""Word-frequency counting."""
import string
from collections import Counter

STRIP = string.punctuation.replace("'", "")


def count(text: str) -> Counter:
    return Counter(w.strip(STRIP) for w in text.lower().split() if w.strip(STRIP))
PY
cat > tallyho/__main__.py <<'PY'
import sys

from tallyho import count

for word, n in count(open(sys.argv[1], encoding="utf-8").read()).most_common(10):
    print(f"{n:6d} {word}")
PY
cat > tests/test_count.py <<'PY'
import unittest

from tallyho import count


class CountTest(unittest.TestCase):
    def test_case_folds(self):
        self.assertEqual(count("The the THE")["the"], 3)

    def test_keeps_apostrophes(self):
        self.assertEqual(count("don't stop")["don't"], 1)


if __name__ == "__main__":
    unittest.main()
PY
cat > justfile <<'JUST'
test:
    python3 -m unittest discover -s tests
JUST
cat > scripts/test.sh <<'SH'
#!/bin/sh
exec python3 -m unittest discover -s tests "$@"
SH
chmod +x scripts/test.sh
git add -A
git commit -qm "tallyho: word counts, tests"
git rev-parse HEAD > "$E2E_RUN/base-commit"
