"""Home-path file rules are written once, as `~/`.

`~/` follows the HOME the CLI started with, so a rule pinned to `//home/jonathan/`
matches nothing when HOME is elsewhere (CI runs with HOME=/home/runner). Keeping
the real home out of another HOME is the sandbox's job.

Only Read(...) and Edit(...) paths are consulted by the CLI; Write, Grep and Glob
path rules are ignored, so they are out of scope here.
"""

import json
import os
import re
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SETTINGS = os.path.join(REPO_ROOT, "runtime", "settings.json")
RULE = re.compile(r"^(Read|Edit)\((.*)\)$")


class PermissionAnchorTest(unittest.TestCase):
    def test_home_rules_use_tilde(self):
        with open(SETTINGS, encoding="utf-8") as fh:
            perms = json.load(fh)["permissions"]
        for kind in ("allow", "deny", "ask"):
            for rule in perms[kind]:
                m = RULE.match(rule)
                if not m:
                    continue
                with self.subTest(kind=kind, rule=rule):
                    self.assertFalse(m.group(2).startswith("//home/"),
                                     f"{kind} {rule} is pinned to one home; write it as ~/")


if __name__ == "__main__":
    unittest.main()
